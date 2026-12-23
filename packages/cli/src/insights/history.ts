import { sourceHash } from "@clickbox/mapper/source-hash";
import { execFileSync } from "node:child_process";

export type Version = {
  /** Every file that had this text, under its current name if it moved. */
  files: string[];
  /** The first and last place in the history where each file got this text. */
  places: ReadonlyMap<string, { first: number; last: number }>;
};
export type History = {
  versions: ReadonlyMap<string, Version>;
  /** What each name in the history is called now. */
  names: ReadonlyMap<string, ReadonlySet<string>>;
  /** Why versions can be missing. */
  missing?: string;
};

// Ten seconds in total. The last three are kept for reading the versions that
// `git log` found, the newest first.
const limit = 10_000;
const forVersions = 3000;
const maxVersions = 50_000;
const maxSize = 1024 * 1024;
const tooLong = "reading all of the Git history takes too long";

// The repository's own configuration can make Git run programs or download
// objects. Transports are blocked too, because Git before 2.45 does not know
// GIT_NO_LAZY_FETCH.
const git = (root: string, deadline: number, args: string[], input?: string) =>
  execFileSync(
    "git",
    [
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      // Settings that would hide changes or renames.
      "-c",
      "log.showRoot=true",
      "-c",
      "diff.renameLimit=1000",
      ...args,
    ],
    {
      cwd: root,
      input,
      // Zero would mean no limit.
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
      // About 200,000 changes, which take well under a second to go through.
      maxBuffer: 32 * maxSize,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "none",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );

type Change = { old: string; blob: string; from?: string; path: string };
const isNone = (blob: string) => /^0+$/.test(blob);
/** Reads `git log --raw -z`, which can end in the middle of a record. */
export function parseLog(output: string): Change[] {
  const tokens = output.split("\0").slice(0, -1);
  const changes: Change[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!.trimStart();
    if (!token.startsWith(":")) continue;
    const [, , old, blob, status] = token.split(" ");
    const first = tokens[++i];
    const second = status!.startsWith("R") ? tokens[++i] : first;
    if (first === undefined || second === undefined) break;
    changes.push(
      first === second
        ? { old: old!, blob: blob!, path: first }
        : { old: old!, blob: blob!, from: first, path: second },
    );
  }
  return changes;
}

/**
 * The current name of the file in each change. The changes come newest first,
 * so a name means the file that had it at that point. A file that moved out of
 * the project keeps the last name that it had there.
 */
function currentNames(changes: Change[], isQuery: (name: string) => boolean) {
  const at = new Map<string, string>();
  const added = new Map<string, string>();
  return changes.map(({ old, blob, from, path }) => {
    // Whatever has the name of a deleted file later is another file, unless it
    // is the same text that was put back.
    if (isNone(blob) && added.get(path) !== old) at.delete(path);
    if (isNone(old)) added.set(path, blob);
    let name = at.get(path) ?? path;
    if (!isQuery(name) && isQuery(path)) name = path;
    if (from !== undefined) {
      at.set(from, name);
      at.delete(path);
    }
    return name;
  });
}

// What Git printed before it ran out of time is still right.
const partial = (cause: unknown) => {
  const { code, stdout } = cause as { code?: string; stdout?: Buffer };
  return code === "ETIMEDOUT" || code === "ENOBUFS"
    ? { changes: parseLog(stdout?.toString("utf8") ?? ""), late: true }
    : undefined;
};

function readLog(root: string, deadline: number) {
  const read = (renames: string) =>
    git(root, deadline, [
      "log",
      // One line of commits, each the parent of the one before, so neither
      // names nor the order are ever in doubt. A merged branch counts as one
      // change.
      "--first-parent",
      "HEAD",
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
  try {
    return { changes: parseLog(read("--find-renames")), late: false };
  } catch (cause) {
    const found = partial(cause);
    if (found) return found;
  }
  // Comparing the contents of moved files fails in a clone without them.
  try {
    return { changes: parseLog(read("--find-renames=100%")), late: false };
  } catch (cause) {
    const found = partial(cause);
    if (found) return found;
    throw cause;
  }
}

function readBlobs(root: string, deadline: number, blobs: string[]) {
  const hashes = new Map<string, string>();
  try {
    const sizes = git(
      root,
      deadline,
      ["cat-file", "--batch-check"],
      blobs.join("\n"),
    )
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => line.split(" "));
    const batches: string[][] = [[]];
    let size = 0;
    for (const [blob, type, bytes] of sizes) {
      if (type !== "blob" || Number(bytes) > maxSize) continue;
      if ((size += Number(bytes)) > 16 * maxSize) {
        batches.push([]);
        size = Number(bytes);
      }
      batches.at(-1)!.push(blob!);
    }
    for (const batch of batches) {
      if (!batch.length) continue;
      const output = git(
        root,
        deadline,
        ["cat-file", "--batch"],
        batch.join("\n"),
      );
      for (let at = 0; at < output.length;) {
        const end = output.indexOf("\n", at);
        const [blob, , bytes] = output.toString("utf8", at, end).split(" ");
        const stop = end + 1 + Number(bytes);
        hashes.set(blob!, sourceHash(output.toString("utf8", end + 1, stop)));
        at = stop + 1;
      }
    }
  } catch (cause) {
    // The versions of the batches before are still right.
    if (!partial(cause)) throw cause;
    return { hashes, late: true };
  }
  return { hashes, late: false };
}

/** The versions of the project's SQL files in the history of this checkout. */
export function history(
  root: string,
  /** Whether a name is one of the project's queries, now or in the past. */
  selects: (path: string) => boolean,
): History {
  const versions = new Map<
    string,
    Map<string, { first: number; last: number }>
  >();
  const names = new Map<string, Set<string>>();
  const missing: string[] = [];
  const deadline = performance.now() + limit;
  try {
    if (
      git(root, deadline, ["rev-parse", "--is-shallow-repository"])
        .toString("utf8")
        .trim() !== "false"
    )
      missing.push("this is a shallow clone");
    const log = readLog(root, deadline - forVersions);
    const selected = new Map<string, boolean>();
    const isQuery = (name: string) => {
      const known = selected.get(name) ?? selects(name);
      selected.set(name, known);
      return known;
    };
    const current = currentNames(log.changes, isQuery);
    // Also a text from a directory that is not included now. Only imports send
    // tags, so if the log has it, the application used it.
    const changes = log.changes
      .map((change, i) => ({ ...change, file: current[i]! }))
      .filter(({ file }) => isQuery(file));
    // A deletion has no new blob.
    const blobs = [
      ...new Set(changes.flatMap(({ blob }) => (isNone(blob) ? [] : [blob]))),
    ];
    if (blobs.length > maxVersions)
      missing.push(
        `only the newest ${maxVersions.toLocaleString("en-US")} versions were read`,
      );
    const wanted = blobs.slice(0, maxVersions);
    const { hashes, late } = wanted.length
      ? readBlobs(root, deadline, wanted)
      : { hashes: new Map<string, string>(), late: false };
    for (const [i, { blob, from, path, file }] of changes.entries()) {
      for (const old of [from, path])
        if (old !== undefined)
          names.set(old, (names.get(old) ?? new Set()).add(file));
      const hash = hashes.get(blob);
      if (hash === undefined) continue;
      const places = versions.get(hash) ?? new Map();
      // The oldest change comes last.
      const first = changes.length - i;
      places.set(file, { first, last: places.get(file)?.last ?? first });
      versions.set(hash, places);
    }
    if (log.late || late) missing.push(tooLong);
    else if (hashes.size < wanted.length)
      missing.push("this clone does not have the text of every version");
  } catch (cause) {
    missing.push(
      partial(cause) ? tooLong : "the Git history could not be read",
    );
  }
  return {
    versions: new Map(
      [...versions].map(([hash, places]) => [
        hash,
        { files: [...places.keys()].sort(), places },
      ]),
    ),
    names,
    ...(missing.length ? { missing: missing.join(", and ") } : {}),
  };
}
