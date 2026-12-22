import { sourceHash } from "@clickbox/mapper/source-hash";
import { execFileSync } from "node:child_process";

export type Version = {
  /** Every file that had this text, under its current name if it moved. */
  files: string[];
  /**
   * Orders the versions of each file by when it first had them. Not times,
   * because a rebase gives many commits the same one.
   */
  introduced: ReadonlyMap<string, number>;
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
// Counts a text once for each file that had it.
const maxFiles = 500_000;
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

type Change = { commit: string; blob: string; from?: string; path: string };
/** Reads `git log --raw -z`, which can end in the middle of a record. */
export function parseLog(output: string): Change[] {
  const tokens = output.split("\0").slice(0, -1);
  const changes: Change[] = [];
  let commit = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!.trimStart();
    if (!token.startsWith(":")) {
      if (/^[0-9a-f]{40,}$/.test(token)) commit = token;
      continue;
    }
    const [, , , blob, status] = token.split(" ");
    const first = tokens[++i];
    const second = status!.startsWith("R") ? tokens[++i] : first;
    if (first === undefined || second === undefined) break;
    changes.push(
      first === second
        ? { commit, blob: blob!, path: first }
        : { commit, blob: blob!, from: first, path: second },
    );
  }
  return changes;
}

/**
 * Follows renames. The changes come newest first, so a name means the file that
 * had it at that point.
 */
function follow(changes: Change[]) {
  const at = new Map<string, string>();
  const moved = new Map<string, string>();
  // Names whose file was deleted later. Whatever has the name now is another.
  const deleted = new Set<string>();
  const names = changes.map(({ blob, from, path }) => {
    if (/^0+$/.test(blob)) {
      at.delete(path);
      deleted.add(path);
    }
    const name = at.get(path) ?? path;
    const ended = deleted.has(path);
    if (from !== undefined) {
      at.set(from, name);
      at.delete(path);
      deleted.delete(path);
      if (ended) deleted.add(from);
      else deleted.delete(from);
      if (!moved.has(from)) moved.set(from, path);
    }
    return { name, ended };
  });
  return { names, moved };
}

/**
 * Names the files that each change can belong to. Renames are certain on the
 * main line, which is what `git log --first-parent` shows. Other branches,
 * merged or not, can use a name for something else at the same time. Stops at
 * the deadline, and then names only the newest changes.
 */
export function currentNames(
  changes: Change[],
  isMain: (commit: string) => boolean,
  exists: (path: string) => boolean,
  deadline = Infinity,
) {
  const main = changes.filter(({ commit }) => isMain(commit));
  const branches = changes.filter(({ commit }) => !isMain(commit));
  const { names, moved } = follow(main);
  // A branch can still use the old name after another branch moved the file.
  const latest = new Map<string, string>();
  const last = (path: string) => {
    const seen = new Set<string>();
    let name = path;
    while (moved.has(name) && !seen.has(name)) {
      const known = latest.get(name);
      if (known !== undefined) {
        name = known;
        break;
      }
      seen.add(name);
      name = moved.get(name)!;
      if (exists(name)) break;
    }
    for (const one of seen) latest.set(one, name);
    return name;
  };
  // Several branches can give the same name to different files.
  const origins = new Map<string, Set<string>>();
  for (const { from, path } of branches)
    if (from !== undefined)
      origins.set(path, (origins.get(path) ?? new Set()).add(from));
  // A move that was never merged is still the file that this branch has. When
  // the names are used for other files too, it can be any of them.
  const candidates = (path: string, name: string) => {
    const all = new Set([path, name]);
    const known = new Set<string>();
    for (const one of all) {
      for (const from of origins.get(one) ?? []) all.add(from);
      for (const now of [one, last(one)]) if (exists(now)) known.add(now);
    }
    return known.size ? [...known] : [last(name)];
  };
  const resolved = new Map<string, string[]>();
  const onBranches = follow(branches).names;
  const all: string[][] = [];
  let nextMain = 0;
  let nextBranch = 0;
  for (const { commit, path } of changes) {
    if (performance.now() > deadline) break;
    if (isMain(commit)) {
      const { name, ended } = names[nextMain++]!;
      all.push([ended || exists(name) ? name : last(name)]);
      continue;
    }
    const { name } = onBranches[nextBranch++]!;
    const key = path + "\0" + name;
    const files = resolved.get(key) ?? candidates(path, name);
    resolved.set(key, files);
    all.push(files);
  }
  return all;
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
      "--all",
      // It can be on no branch.
      "HEAD",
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
      "--format=%H",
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

/** Every version of the project's SQL files in the local Git repository. */
export function history(
  root: string,
  exists: (path: string) => boolean,
  /** Whether a name is one of the project's queries, now or in the past. */
  selects: (path: string) => boolean,
): History {
  type Orders = Map<string, number>;
  const found = new Map<string, { main: Orders; branches: Orders }>();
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
    const logs = deadline - forVersions;
    // The main line, where every commit follows from the one before.
    const line = new Map(
      git(root, logs, ["rev-list", "--first-parent", "HEAD"])
        .toString("utf8")
        .split("\n")
        .map((commit, i) => [commit, i]),
    );
    const isMain = (commit: string) => line.has(commit);
    const log = readLog(root, logs);
    // `git log` can show commits from one second in the wrong order.
    const main = log.changes
      .filter(({ commit }) => isMain(commit))
      .sort((a, b) => line.get(a.commit)! - line.get(b.commit)!)
      .values();
    log.changes = log.changes.map((change) =>
      isMain(change.commit) ? main.next().value! : change,
    );
    const current = currentNames(
      log.changes,
      isMain,
      exists,
      deadline - forVersions / 2,
    );
    const selected = new Map<string, boolean>();
    const isQuery = (name: string) => {
      const known = selected.get(name) ?? selects(name);
      selected.set(name, known);
      return known;
    };
    // Many changes share one list of names.
    const queries = new Map<string[], string[]>();
    const changes: (Change & { files: string[] })[] = [];
    // The files that had a text on the main line.
    const onMain = new Map<string, Set<string>>();
    let unnamed = current.length < log.changes.length;
    for (const [i, all] of current.entries()) {
      if (performance.now() > deadline) {
        unnamed = true;
        break;
      }
      const change = log.changes[i]!;
      // Also a text from a directory that is not included now. Only imports
      // send tags, so if the log has it, the application used it.
      let files = queries.get(all) ?? all.filter(isQuery);
      queries.set(all, files);
      // It was a query until it moved out of the project.
      if (!files.length && isQuery(change.path)) files = [change.path];
      if (!files.length) continue;
      changes.push({ ...change, files });
      if (isMain(change.commit))
        onMain.set(
          change.blob,
          files.reduce(
            (known, name) => known.add(name),
            onMain.get(change.blob) ?? new Set<string>(),
          ),
        );
    }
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
    const { hashes, late } = wanted.length
      ? readBlobs(root, deadline, wanted)
      : { hashes: new Map<string, string>(), late: false };
    let unread = false;
    let total = 0;
    for (const [i, { commit, blob, from, path, files }] of changes.entries()) {
      total += files.length;
      if (performance.now() > deadline || total > maxFiles) {
        unread = true;
        break;
      }
      const order = changes.length - i;
      const hash = hashes.get(blob);
      const version =
        hash === undefined
          ? undefined
          : (found.get(hash) ?? { main: new Map(), branches: new Map() });
      if (hash !== undefined && version) found.set(hash, version);
      // The main line can show which of several files a branch changed.
      const certain = onMain.get(blob);
      const known =
        files.length > 1 && certain
          ? files.filter((name) => certain.has(name))
          : [];
      for (const name of known.length ? known : files) {
        for (const old of [from, path])
          if (old !== undefined)
            names.set(old, (names.get(old) ?? new Set()).add(name));
        // The oldest change comes last.
        version?.[isMain(commit) ? "main" : "branches"].set(name, order);
      }
    }
    if (log.late || unnamed || late || unread) missing.push(tooLong);
    else if (hashes.size < wanted.length)
      missing.push("this clone does not have the text of every version");
  } catch (cause) {
    missing.push(
      partial(cause) ? tooLong : "the Git history could not be read",
    );
  }
  const versions = new Map<string, Version>();
  for (const [hash, { main, branches }] of found) {
    // A branch can be merged long after its commits were made.
    const introduced = new Map([...branches, ...main]);
    versions.set(hash, { files: [...introduced.keys()].sort(), introduced });
  }
  return {
    versions,
    names,
    ...(missing.length ? { missing: missing.join(", and ") } : {}),
  };
}
