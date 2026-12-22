import { sourceHash } from "@clickbox/mapper/source-hash";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export type Version = {
  /** Every file that had this text, under its current name if it moved. */
  files: string[];
  /**
   * Orders versions by when they were first committed. Not a time, because a
   * rebase gives many commits the same one.
   */
  introduced: number;
};
export type History = {
  versions: ReadonlyMap<string, Version>;
  /** What each name in the history is called now. */
  names: ReadonlyMap<string, ReadonlySet<string>>;
  /** Why versions can be missing. */
  missing?: string;
};

// Ten seconds of `git log`, the newest commits first.
const time = 10_000;
const maxVersions = 50_000;
const maxSize = 1024 * 1024;

// The repository's own configuration can make Git run programs or download
// objects. Transports are blocked too, because Git before 2.45 does not know
// GIT_NO_LAZY_FETCH.
const git = (root: string, args: string[], input?: string) =>
  execFileSync(
    "git",
    [
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    {
      cwd: root,
      input,
      timeout: time,
      maxBuffer: 256 * 1024 * 1024,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "none",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );

type Change = { blob: string; from?: string; path: string };
/** Reads `git log --raw -z`, which can end in the middle of a record. */
export function parseLog(output: string): Change[] {
  const tokens = output.split("\0").slice(0, -1);
  const changes: Change[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!.trimStart();
    if (!token.startsWith(":")) continue;
    const [, , , blob, status] = token.split(" ");
    const first = tokens[++i];
    const second = status!.startsWith("R") ? tokens[++i] : first;
    if (first === undefined || second === undefined) break;
    changes.push(
      first === second
        ? { blob: blob!, path: first }
        : { blob: blob!, from: first, path: second },
    );
  }
  return changes;
}

/**
 * Follows renames. The changes come newest first, so a name means the file that
 * had it at that point.
 */
export function currentNames(
  changes: Change[],
  exists: (path: string) => boolean,
) {
  const at = new Map<string, string>();
  const moved = new Map<string, string>();
  const steps = changes.map(({ from, path }) => {
    const name = at.get(path) ?? path;
    if (from !== undefined) {
      at.set(from, name);
      at.delete(path);
      if (!moved.has(from)) moved.set(from, path);
    }
    return name;
  });
  // A branch can still use the old name after another branch moved the file.
  return steps.map((name) => {
    const seen = new Set<string>();
    while (!exists(name) && moved.has(name) && !seen.has(name)) {
      seen.add(name);
      name = moved.get(name)!;
    }
    return name;
  });
}

function readLog(root: string) {
  const read = (renames: string) =>
    git(root, [
      "log",
      "--all",
      // Sorting by topology would print nothing until all commits are read.
      "--full-history",
      "--diff-merges=first-parent",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-abbrev",
      "--relative",
      "--raw",
      "-z",
      "--format=",
      renames,
      "--",
      ":(glob)**/*.sql",
    ]).toString("utf8");
  // What Git printed before it ran out of time is still right.
  const partial = (cause: unknown) => {
    const { code, stdout } = cause as { code?: string; stdout?: Buffer };
    return code === "ETIMEDOUT" || code === "ENOBUFS"
      ? { output: stdout?.toString("utf8") ?? "", late: true }
      : undefined;
  };
  try {
    return { output: read("--find-renames"), late: false };
  } catch (cause) {
    const found = partial(cause);
    if (found) return found;
  }
  // Comparing the contents of moved files fails in a clone without them.
  try {
    return { output: read("--find-renames=100%"), late: false };
  } catch (cause) {
    const found = partial(cause);
    if (found) return found;
    throw cause;
  }
}

function readBlobs(root: string, blobs: string[]) {
  const hashes = new Map<string, string>();
  const sizes = git(root, ["cat-file", "--batch-check"], blobs.join("\n"))
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.split(" "));
  const batches: string[][] = [[]];
  let size = 0;
  for (const [blob, type, bytes] of sizes) {
    if (type !== "blob" || Number(bytes) > maxSize) continue;
    if ((size += Number(bytes)) > 64 * maxSize) {
      batches.push([]);
      size = Number(bytes);
    }
    batches.at(-1)!.push(blob!);
  }
  for (const batch of batches) {
    if (!batch.length) continue;
    const output = git(root, ["cat-file", "--batch"], batch.join("\n"));
    for (let at = 0; at < output.length;) {
      const end = output.indexOf("\n", at);
      const [blob, , bytes] = output.toString("utf8", at, end).split(" ");
      const stop = end + 1 + Number(bytes);
      hashes.set(blob!, sourceHash(output.toString("utf8", end + 1, stop)));
      at = stop + 1;
    }
  }
  return hashes;
}

/** Every version of the project's SQL files in the local Git repository. */
export function history(
  root: string,
  exists: (path: string) => boolean,
  ignored: (file: string) => boolean,
): History {
  const versions = new Map<string, Version>();
  const names = new Map<string, Set<string>>();
  const missing: string[] = [];
  try {
    if (
      git(root, ["rev-parse", "--is-shallow-repository"])
        .toString("utf8")
        .trim() !== "false"
    )
      missing.push("this is a shallow clone");
    const { output, late } = readLog(root);
    if (late)
      missing.push("reading the Git history took longer than ten seconds");
    const all = parseLog(output);
    const current = currentNames(all, exists);
    const changes = all.flatMap((change, i) =>
      ignored(join(root, change.path)) || ignored(join(root, current[i]!))
        ? []
        : [{ ...change, name: current[i]! }],
    );
    // A deletion has no new blob.
    const blobs = [
      ...new Set(
        changes.flatMap(({ blob }) => (/^0+$/.test(blob) ? [] : [blob])),
      ),
    ];
    if (blobs.length > maxVersions)
      missing.push(
        `only the newest ${maxVersions.toLocaleString("en-US")} versions were read`,
      );
    const wanted = blobs.slice(0, maxVersions);
    const hashes = wanted.length
      ? readBlobs(root, wanted)
      : new Map<string, string>();
    if (hashes.size < wanted.length)
      missing.push("this clone does not have the text of every version");
    for (const [i, { blob, from, path, name }] of changes.entries()) {
      const order = changes.length - i;
      for (const old of [from, path])
        if (old !== undefined)
          names.set(old, (names.get(old) ?? new Set()).add(name));
      const hash = hashes.get(blob);
      if (!hash) continue;
      const version = versions.get(hash);
      if (!version) versions.set(hash, { files: [name], introduced: order });
      else {
        if (!version.files.includes(name)) version.files.push(name);
        version.introduced = Math.min(version.introduced, order);
      }
    }
  } catch {
    missing.push("the Git history could not be read");
  }
  for (const version of versions.values()) version.files.sort();
  return {
    versions,
    names,
    ...(missing.length ? { missing: missing.join(", and ") } : {}),
  };
}
