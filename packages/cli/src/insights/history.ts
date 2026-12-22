import { sourceHash } from "@clickbox/mapper/source-hash";
import { execFileSync } from "node:child_process";

export type Version = {
  /** Every file that had this text, under its current name if it moved. */
  files: string[];
  /**
   * The first and last place in the history where each file got this text.
   * Not times, because a rebase gives many commits the same one.
   */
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

type Change = {
  commit: string;
  blob: string;
  from?: string;
  path: string;
  /** Whether this commit made the file. */
  added?: boolean;
};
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
        ? {
            commit,
            blob: blob!,
            path: first,
            ...(status === "A" ? { added: true } : {}),
          }
        : { commit, blob: blob!, from: first, path: second },
    );
  }
  return changes;
}

/**
 * Follows the renames of one line of commits, the newest first, so a name means
 * the file that had it at that point.
 */
function follow(changes: Change[]) {
  const at = new Map<string, string>();
  return changes.map(({ blob, from, path }) => {
    // Whatever has the name of a deleted file later is another file.
    if (/^0+$/.test(blob)) at.delete(path);
    const name = at.get(path) ?? path;
    if (from !== undefined) {
      at.set(from, name);
      at.delete(path);
    }
    return name;
  });
}

type Names = Map<string, Set<string>>;
const link = (names: Names, from: string, to: string) =>
  names.set(from, (names.get(from) ?? new Set()).add(to));
function reach(names: Names, start: string) {
  const all = new Set([start]);
  // A set also visits what is added on the way.
  for (const one of all) for (const next of names.get(one) ?? []) all.add(next);
  return all;
}

/**
 * Names the files that each change can belong to. That is certain on the main
 * line, which is what `git log --first-parent` shows. Other branches, merged or
 * not, can use a name for something else at the same time, so their changes get
 * every file that a rename can connect them to. Stops at the deadline, and then
 * names only the newest changes.
 */
export function currentNames(
  changes: Change[],
  isMain: (commit: string) => boolean,
  exists: (path: string) => boolean,
  deadline = Infinity,
) {
  const main = changes.filter(({ commit }) => isMain(commit));
  const names = follow(main);
  // What each name on the main line is called now, and the moves on branches.
  const now: Names = new Map();
  const lastNames = new Set(names);
  const forward: Names = new Map();
  const back: Names = new Map();
  const addedOnBranch = new Set<string>();
  for (const [i, { from }] of main.entries())
    if (from !== undefined) link(now, from, names[i]!);
  for (const { commit, from, path, added } of changes) {
    if (isMain(commit)) continue;
    if (added) addedOnBranch.add(path);
    if (from !== undefined) {
      link(forward, from, path);
      link(back, path, from);
    }
  }
  const candidates = (path: string) => {
    const later = reach(forward, path);
    const earlier = reach(back, path);
    const known = new Set<string>();
    for (const one of [...later, ...earlier]) {
      // Also a file that the main line deleted under this name.
      if (exists(one) || lastNames.has(one)) known.add(one);
      for (const name of now.get(one) ?? []) known.add(name);
    }
    // What the file was called last if the main line never had it.
    const ends = [...later].filter((one) => !forward.has(one));
    const own = ends.length ? ends : [path];
    const merged = known.size ? [...known] : own;
    const isNew = [...earlier].some((one) => addedOnBranch.has(one));
    return { merged, all: isNew ? [...new Set([...merged, ...own])] : merged };
  };
  const resolved = new Map<string, ReturnType<typeof candidates>>();
  const onMain = new Set(main.map(({ path, blob }) => path + "\0" + blob));
  const all: string[][] = [];
  let next = 0;
  for (const { commit, path, blob } of changes) {
    if (performance.now() > deadline) break;
    if (isMain(commit)) {
      all.push([names[next++]!]);
      continue;
    }
    const files = resolved.get(path) ?? candidates(path);
    resolved.set(path, files);
    // A file that the main line got with this text is not another new one.
    all.push(onMain.has(path + "\0" + blob) ? files.merged : files.all);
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

const readCommits = (root: string, deadline: number, args: string[]) =>
  git(root, deadline, ["rev-list", ...args])
    .toString("utf8")
    .trimEnd()
    .split("\n");

/**
 * Numbers all commits, the oldest first. The input has the time, name and
 * parents of each, by date but never a parent before its child. Commits on
 * parallel branches from the same second get one place, because nothing shows
 * which came first. Their order still puts parents first.
 */
export function placeCommits(lines: string[]) {
  const commits = lines.map((line) => line.split(" "));
  // A wrong clock can give a commit an earlier time than its parent. Never go
  // back in time, or two parallel commits from one second could end up apart.
  const times = commits.map(([time]) => Number(time));
  for (let i = times.length - 2; i >= 0; i--)
    times[i] = Math.max(times[i]!, times[i + 1]!);
  const places = new Map<string, { order: number; place: number }>();
  for (let from = 0; from < commits.length;) {
    let to = from + 1;
    let isLine = true;
    for (; times[to] === times[from]; to++)
      isLine &&= commits[to - 1]!.includes(commits[to]![1]!, 2);
    for (let i = from; i < to; i++)
      places.set(commits[i]![1]!, {
        order: commits.length - i,
        place: commits.length - (isLine ? i : from),
      });
    from = to;
  }
  return places;
}

function readLog(root: string, deadline: number) {
  const read = (renames: string) =>
    git(root, deadline, [
      "log",
      // HEAD can be on no branch.
      "HEAD",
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
  const found = new Map<string, Map<string, { first: number; last: number }>>();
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
    const line = new Set(readCommits(root, logs, ["--first-parent", "HEAD"]));
    const isMain = (commit: string) => line.has(commit);
    // By date, but never a parent before its child. `git log` does not promise
    // that, and would print nothing until it has read all commits if asked to.
    const commits = placeCommits(
      readCommits(root, logs, [
        "--date-order",
        "--timestamp",
        "--parents",
        "HEAD",
        "--all",
      ]),
    );
    const orderOf = ({ commit }: Change) => commits.get(commit)?.order ?? 0;
    const log = readLog(root, logs);
    log.changes.sort((a, b) => orderOf(b) - orderOf(a));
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
    for (const change of changes) {
      const { blob, from, path, files } = change;
      total += files.length;
      if (performance.now() > deadline || total > maxFiles) {
        unread = true;
        break;
      }
      const place = commits.get(change.commit)?.place ?? 0;
      const hash = hashes.get(blob);
      const places =
        hash === undefined ? undefined : (found.get(hash) ?? new Map());
      if (hash !== undefined && places) found.set(hash, places);
      for (const name of files) {
        for (const old of [from, path])
          if (old !== undefined) link(names, old, name);
        // The oldest change comes last.
        places?.set(name, {
          first: place,
          last: places.get(name)?.last ?? place,
        });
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
  for (const [hash, places] of found)
    versions.set(hash, { files: [...places.keys()].sort(), places });
  return {
    versions,
    names,
    ...(missing.length ? { missing: missing.join(", and ") } : {}),
  };
}
