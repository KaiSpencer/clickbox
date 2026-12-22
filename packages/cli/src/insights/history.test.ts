import { sourceHash } from "@clickbox/mapper/source-hash";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { currentNames, history, parseLog, placeCommits } from "./history.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});
const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), "clickbox-history-"));
  made.push(dir);
  return dir;
};
const read = (dir: string) =>
  history(
    dir,
    (path) => existsSync(join(dir, path)),
    (path) => /^(app\/)?queries\//.test(path),
  );
const sql = (name: string, extra = "") =>
  `SELECT ${name} AS a_rather_long_column\nFROM events\nWHERE id = 1\nORDER BY id\n${extra}`;

function repository(secondsBetween = 0) {
  const dir = directory();
  let time = 1_700_000_000;
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...process.env,
        GIT_COMMITTER_DATE: `${time} +0000`,
        GIT_AUTHOR_DATE: `${time} +0000`,
      },
    });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  git("config", "uploadpack.allowFilter", "true");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  return {
    dir,
    git,
    write,
    // By default all in the same second, as after a rebase.
    commit: () => {
      git("add", "-A");
      git("commit", "-q", "-m", "change");
      time += secondsBetween;
    },
  };
}

test("links old versions to the current name of a file", () => {
  const { dir, git, write, commit } = repository();
  write("queries/old.sql", sql("one"));
  commit();
  write("queries/old.sql", sql("two").replaceAll("\n", "\r\n"));
  commit();
  git("mv", "queries/old.sql", "queries/new.sql");
  write("queries/new.sql", sql("two", "-- moved\n"));
  commit();
  // Another file takes the old name.
  write("queries/old.sql", "SELECT 'something else entirely'\n");
  commit();
  write("migrations/one.sql", "SELECT 'migration'\n");
  commit();
  const { versions, names, missing } = read(dir);
  expect(missing).toBeUndefined();
  expect(versions.get(sourceHash(sql("one")))?.files).toEqual([
    "queries/new.sql",
  ]);
  expect(versions.get(sourceHash(sql("two")))?.files).toEqual([
    "queries/new.sql",
  ]);
  expect(
    versions.get(sourceHash("SELECT 'something else entirely'\n"))?.files,
  ).toEqual(["queries/old.sql"]);
  expect(versions.has(sourceHash("SELECT 'migration'\n"))).toBe(false);
  expect(names.get("queries/old.sql")).toEqual(
    new Set(["queries/new.sql", "queries/old.sql"]),
  );
});

test("names every file that had a text, also deleted ones and other branches", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("shared"));
  commit();
  write("queries/copy.sql", sql("shared"));
  commit();
  write("queries/copy.sql", "SELECT 'different now'\n");
  commit();
  git("checkout", "-q", "-b", "never-merged");
  write("queries/branch only.sql", sql("branch"));
  commit();
  git("checkout", "-q", "main");
  const { versions } = read(dir);
  expect(versions.get(sourceHash(sql("shared")))?.files).toEqual([
    "queries/a.sql",
    "queries/copy.sql",
  ]);
  expect(versions.get(sourceHash(sql("branch")))?.files).toEqual([
    "queries/branch only.sql",
  ]);
});

test("a revert does not make an old version new", () => {
  const { dir, git, write, commit } = repository();
  for (const name of ["one", "two", "one", "three"]) {
    write("queries/a.sql", sql(name));
    commit();
  }
  // Git can be told to leave out the first commit.
  git("config", "log.showRoot", "false");
  const { versions } = read(dir);
  const place = (name: string) =>
    versions.get(sourceHash(sql(name)))!.places.get("queries/a.sql");
  expect(place("one")).toEqual({ first: 1, last: 3 });
  expect(place("two")).toEqual({ first: 2, last: 2 });
  expect(place("three")).toEqual({ first: 4, last: 4 });
});

test("downloads nothing in a partial clone and reports what is missing", () => {
  const { dir, git, write, commit } = repository();
  write("queries/old.sql", sql("one"));
  commit();
  git("mv", "queries/old.sql", "queries/a.sql");
  commit();
  write("queries/a.sql", sql("two"));
  commit();
  const clone = join(directory(), "clone");
  git(
    "clone",
    "-q",
    "--no-local",
    "--filter=blob:none",
    "file://" + dir,
    clone,
  );
  const absent = () =>
    execFileSync("git", ["rev-list", "--objects", "--all", "--missing=print"], {
      cwd: clone,
      encoding: "utf8",
    }).match(/^\?/gm)?.length ?? 0;
  expect(absent()).toBe(1);
  // Every connection to this remote goes through a program that leaves a mark.
  const connected = join(directory(), "connected");
  const program = join(directory(), "ssh.sh");
  writeFileSync(program, `#!/bin/sh\necho "$@" >> '${connected}'\nexit 1\n`);
  chmodSync(program, 0o755);
  const inClone = (...args: string[]) =>
    execFileSync("git", args, { cwd: clone, stdio: "ignore" });
  inClone("remote", "set-url", "origin", "ssh://git@example.invalid/repo");
  inClone("config", "core.sshCommand", program);
  const { versions, missing } = read(clone);
  expect(existsSync(connected)).toBe(false);
  expect(absent()).toBe(1);
  // Git on its own does try to download the text.
  expect(() => inClone("cat-file", "-p", "HEAD~2:queries/old.sql")).toThrow();
  expect(existsSync(connected)).toBe(true);
  expect(missing).toContain("does not have the text of every version");
  expect(versions.get(sourceHash(sql("two")))?.files).toEqual([
    "queries/a.sql",
  ]);
  expect(versions.has(sourceHash(sql("one")))).toBe(false);
});

test("reads a shallow clone and says that it is one", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  write("queries/a.sql", sql("two"));
  commit();
  const clone = join(directory(), "clone");
  git("clone", "-q", "--depth=1", "file://" + dir, clone);
  const { versions, missing } = read(clone);
  expect(missing).toContain("shallow clone");
  expect([...versions.keys()]).toEqual([sourceHash(sql("two"))]);
});

test("runs no program that the repository configures", () => {
  const { dir, git, write, commit } = repository();
  const marker = join(directory(), "ran");
  const script = join(directory(), "program.sh");
  writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\ncat "$1"\n`);
  chmodSync(script, 0o755);
  write("queries/a.sql", sql("one"));
  write(".gitattributes", "*.sql diff=evil filter=evil\n");
  commit();
  write("queries/a.sql", sql("two"));
  commit();
  for (const [name, value] of [
    ["diff.external", script],
    ["diff.evil.command", script],
    ["diff.evil.textconv", script],
    ["filter.evil.smudge", script],
    ["core.fsmonitor", script],
    ["core.pager", script],
    ["gpg.program", script],
    ["log.showSignature", "true"],
  ] as const)
    git("config", name, value);
  const { versions, missing } = read(dir);
  expect(missing).toBeUndefined();
  expect(versions.size).toBe(2);
  expect(existsSync(marker)).toBe(false);
});

test("reads a project in a subdirectory and works without a repository", () => {
  const { dir, write, commit } = repository();
  write("app/queries/a.sql", sql("one"));
  write("other/queries/b.sql", sql("other"));
  commit();
  const { versions } = read(join(dir, "app"));
  expect([...versions.values()].map((v) => v.files)).toEqual([
    ["queries/a.sql"],
  ]);
  const none = read(directory());
  expect(none.versions.size).toBe(0);
  expect(none.missing).toContain("could not be read");
  const path = process.env.PATH;
  try {
    process.env.PATH = directory();
    expect(read(dir).missing).toContain("could not be read");
  } finally {
    process.env.PATH = path;
  }
});

test("drops a record that Git did not finish", () => {
  const record = `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0q/a.sql\0`;
  const commit = "c".repeat(40);
  const full = `${commit}\0\n${record}${"d".repeat(40)}\0\n${record}`;
  expect(parseLog(full)).toHaveLength(2);
  expect(parseLog(full.slice(0, -3))).toEqual([
    { commit, blob: "b".repeat(40), path: "q/a.sql" },
  ]);
});

test("keeps a file when a branch that was never merged moved it", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "never-merged");
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/b.sql", sql("one", "-- on the branch\n"));
  commit();
  git("checkout", "-q", "main");
  write("queries/a.sql", sql("two"));
  commit();
  const { versions, names } = read(dir);
  for (const text of [sql("one"), sql("two"), sql("one", "-- on the branch\n")])
    expect(versions.get(sourceHash(text))?.files).toEqual(["queries/a.sql"]);
  expect(names.get("queries/b.sql")).toEqual(new Set(["queries/a.sql"]));
});

test("names both files when two branches use one name differently", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "never-merged");
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/b.sql", sql("one", "-- on the branch\n"));
  commit();
  git("checkout", "-q", "main");
  write("queries/b.sql", "SELECT 'something else entirely'\n");
  commit();
  const { versions } = read(dir);
  expect(
    versions.get(sourceHash(sql("one", "-- on the branch\n")))?.files,
  ).toEqual(["queries/a.sql", "queries/b.sql"]);
  expect(
    versions.get(sourceHash("SELECT 'something else entirely'\n"))?.files,
  ).toEqual(["queries/b.sql"]);
});

test("keeps apart what several unmerged branches moved to one name", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  write("queries/c.sql", "SELECT 'something else entirely'\n");
  commit();
  for (const name of ["a", "c"]) {
    git("checkout", "-q", "-b", "from-" + name, "main");
    git("mv", `queries/${name}.sql`, "queries/b.sql");
    commit();
    write("queries/b.sql", `SELECT 'edited ${name}'\n`);
    commit();
  }
  git("checkout", "-q", "main");
  const { versions } = read(dir);
  for (const name of ["a", "c"])
    expect(
      versions.get(sourceHash(`SELECT 'edited ${name}'\n`))?.files,
    ).toEqual(["queries/a.sql", "queries/c.sql"]);
});

test("follows ten thousand moves, and stops at its deadline", () => {
  const commit = "";
  const blob = "b".repeat(40);
  const chain = Array.from({ length: 10_000 }, (_, i) => ({
    commit,
    blob,
    from: `${9999 - i}.sql`,
    path: `${10_000 - i}.sql`,
  }));
  const isFirst = (path: string) => path === "0.sql";
  const never = () => false;
  const files = currentNames(chain.slice(-500), never, isFirst);
  expect(new Set(files.flat())).toEqual(new Set(["0.sql"]));
  const start = performance.now();
  const late = currentNames(chain, never, isFirst, start + 200);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(late.length).toBeLessThan(chain.length);
});

test("follows a file on a branch that still has its old name", () => {
  const blob = "b".repeat(40);
  const names = (paths: string[], changes: [string, string, string?][]) =>
    currentNames(
      changes.map(([commit, path, from]) => ({
        commit,
        blob,
        path,
        ...(from ? { from } : {}),
      })),
      (commit) => commit === "main",
      (path) => paths.includes(path),
    );
  expect(
    names(
      ["new.sql"],
      [
        ["branch", "old.sql"],
        ["main", "new.sql", "old.sql"],
        ["main", "old.sql"],
      ],
    ),
  ).toEqual([["new.sql"], ["new.sql"], ["new.sql"]]);
  // With another file under the old name, it can be either.
  expect(
    names(
      ["new.sql", "old.sql"],
      [
        ["main", "old.sql"],
        ["branch", "old.sql"],
        ["main", "new.sql", "old.sql"],
        ["main", "old.sql"],
      ],
    ),
  ).toEqual([["old.sql"], ["old.sql", "new.sql"], ["new.sql"], ["new.sql"]]);
});

test("does not give a merged branch to a file that took the old name", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "feature");
  write("queries/a.sql", sql("two"));
  commit();
  write("queries/a.sql", sql("three"));
  commit();
  git("checkout", "-q", "main");
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  git("merge", "-q", "--no-commit", "-s", "ours", "feature");
  write("queries/b.sql", sql("three"));
  commit();
  const { versions } = read(dir);
  const files = (text: string) => versions.get(sourceHash(text))?.files;
  expect(files(sql("one"))).toEqual(["queries/b.sql"]);
  // The branch had these under the old name, so they can be either.
  expect(files(sql("three"))).toEqual(["queries/a.sql", "queries/b.sql"]);
  expect(files(sql("two"))).toEqual(["queries/a.sql", "queries/b.sql"]);
  expect(files("SELECT 'something else entirely'\n")).toEqual([
    "queries/a.sql",
  ]);
});

test("does not order versions that a branch and the main line had in another order", () => {
  const { dir, git, write, commit } = repository(1);
  write("queries/a.sql", sql("zero"));
  commit();
  git("checkout", "-q", "-b", "feature");
  write("queries/a.sql", sql("one"));
  commit();
  write("queries/a.sql", sql("two"));
  commit();
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "feature");
  // Restores a version that the main line did not have before.
  write("queries/a.sql", sql("one"));
  commit();
  write("queries/a.sql", sql("three"));
  commit();
  const { versions } = read(dir);
  const order = (name: string) =>
    versions.get(sourceHash(sql(name)))!.places.get("queries/a.sql")!;
  expect(order("one").first).toBeLessThan(order("two").last);
  expect(order("two").first).toBeLessThan(order("one").last);
  for (const name of ["one", "two"]) {
    expect(order("zero").last).toBeLessThan(order(name).first);
    expect(order(name).last).toBeLessThan(order("three").first);
  }
});

test("keeps the places of a version on every branch", () => {
  const { dir, git, write, commit } = repository(1);
  write("queries/a.sql", sql("zero"));
  commit();
  git("checkout", "-q", "-b", "experiment");
  write("queries/a.sql", sql("B"));
  commit();
  git("checkout", "-q", "-b", "feature", "main");
  for (const name of ["A", "B", "C"]) {
    write("queries/a.sql", sql(name));
    commit();
  }
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "feature");
  write("queries/a.sql", sql("A"));
  commit();
  const { versions } = read(dir);
  const place = (name: string) =>
    versions.get(sourceHash(sql(name)))!.places.get("queries/a.sql")!;
  // A is not known to be newer than B.
  expect(place("A").first).toBeLessThan(place("B").last);
});

test("puts a commit after its parents when all share one second", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("zero"));
  commit();
  git("checkout", "-q", "-b", "feature");
  for (const name of ["A", "B", "C"]) {
    write("queries/a.sql", sql(name));
    commit();
    if (name === "B") git("branch", "half-way");
  }
  git("checkout", "-q", "main");
  const { versions } = read(dir);
  expect(
    ["zero", "A", "B", "C"].map(
      (name) =>
        versions.get(sourceHash(sql(name)))!.places.get("queries/a.sql")!.first,
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("names a deleted file that a branch changed under another name", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "feature");
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/b.sql", sql("two"));
  commit();
  write("queries/b.sql", sql("one"));
  commit();
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "feature");
  git("rm", "-q", "queries/b.sql");
  commit();
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  const { versions, names } = read(dir);
  expect(versions.get(sourceHash(sql("two")))?.files).toContain(
    "queries/b.sql",
  );
  expect(names.get("queries/b.sql")).toContain("queries/b.sql");
});

test("does not order parallel commits from one second", () => {
  // c and b are parallel, d merges them, and e to f are one line.
  const lines = ["9 f e", "9 e d", "7 d c b", "5 c a", "5 b a", "5 a z", "1 z"];
  const places = [...placeCommits(lines)];
  expect(places.map(([, { order }]) => order)).toEqual([7, 6, 5, 4, 3, 2, 1]);
  expect(
    Object.fromEntries(places.map(([commit, { place }]) => [commit, place])),
  ).toEqual({
    f: 7,
    e: 6,
    d: 5,
    c: 4,
    b: 4,
    a: 4,
    z: 1,
  });
  // The clock of d was behind, so its parent c is not next to b.
  const skewed = [...placeCommits(["5 b a", "4 d c", "5 c a", "1 a"])];
  expect(skewed.map(([, { place }]) => place)).toEqual([4, 4, 4, 1]);
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("zero"));
  commit();
  for (const name of ["alpha", "beta"]) {
    git("checkout", "-q", "-b", name, "main");
    write("queries/a.sql", sql(name));
    commit();
  }
  const placesNow = () => {
    const { versions } = read(dir);
    return ["alpha", "beta"].map((name) =>
      versions.get(sourceHash(sql(name)))!.places.get("queries/a.sql"),
    );
  };
  const [alpha, beta] = placesNow();
  expect(alpha).toEqual(beta);
  git("branch", "-m", "alpha", "zeta");
  expect(placesNow()).toEqual([alpha, beta]);
});

test("names a deleted file that took the name of a moved one", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  git("checkout", "-q", "-b", "feature");
  write("queries/a.sql", "SELECT 'something else, changed'\n");
  commit();
  git("checkout", "-q", "main");
  git("rm", "-q", "queries/a.sql");
  commit();
  const { versions } = read(dir);
  expect(
    versions.get(sourceHash("SELECT 'something else, changed'\n"))?.files,
  ).toEqual(["queries/a.sql", "queries/b.sql"]);
});

test("names a new file that a branch made under the old name of another", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  git("checkout", "-q", "-b", "never-merged");
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  git("checkout", "-q", "main");
  const { versions } = read(dir);
  expect(versions.get(sourceHash(sql("one")))?.files).toEqual([
    "queries/b.sql",
  ]);
  expect(
    versions.get(sourceHash("SELECT 'something else entirely'\n"))?.files,
  ).toEqual(["queries/a.sql", "queries/b.sql"]);
});

test("follows a file that a branch made and the main line moved", () => {
  const { dir, git, write, commit } = repository();
  write("queries/other.sql", "SELECT 0\n");
  commit();
  git("checkout", "-q", "-b", "feature");
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "main");
  git("merge", "-q", "--squash", "feature");
  commit();
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  const { versions } = read(dir);
  expect(versions.get(sourceHash(sql("one")))?.files).toEqual([
    "queries/b.sql",
  ]);
});

test("follows a branch through a name that was used twice", () => {
  const { dir, git, write, commit } = repository(1);
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "never-merged");
  write("queries/a.sql", sql("two"));
  commit();
  git("checkout", "-q", "main");
  for (const [from, to] of ["ab", "bc"]) {
    git("mv", `queries/${from}.sql`, `queries/${to}.sql`);
    commit();
  }
  write("queries/b.sql", "SELECT 'something else entirely'\n");
  commit();
  git("mv", "queries/b.sql", "queries/d.sql");
  commit();
  const { versions } = read(dir);
  for (const name of ["one", "two"])
    expect(versions.get(sourceHash(sql(name)))?.files).toEqual([
      "queries/c.sql",
    ]);
});

test("keeps apart new files that two branches gave one name", () => {
  const { dir, git, write, commit } = repository(1);
  write("queries/other.sql", "SELECT 0\n");
  commit();
  for (const name of ["u", "w"]) {
    git("checkout", "-q", "-b", name, "main");
    write("queries/new.sql", sql("draft_" + name));
    commit();
    git("mv", "queries/new.sql", `queries/${name}.sql`);
    commit();
  }
  git("checkout", "-q", "main");
  for (const name of ["u", "w"]) git("merge", "-q", "--no-ff", name);
  const { versions } = read(dir);
  for (const name of ["u", "w"])
    expect(versions.get(sourceHash(sql("draft_" + name)))?.files).toContain(
      `queries/${name}.sql`,
    );
});

test("names both files when a branch gives one the old text of the other", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/b.sql", sql("two"));
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  git("checkout", "-q", "-b", "never-merged");
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "main");
  const { versions } = read(dir);
  expect(versions.get(sourceHash(sql("one")))?.files).toEqual([
    "queries/a.sql",
    "queries/b.sql",
  ]);
});

test("stops after ten seconds in total and keeps what it found", () => {
  const { dir, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  // Every call to Git appears to take four seconds.
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => {
    now += 4000;
    return now;
  });
  try {
    expect(read(dir).missing).toContain("takes too long");
  } finally {
    clock.mockRestore();
  }
});

test("names many files with the same text", () => {
  const { dir, write, commit } = repository();
  for (let i = 0; i < 2000; i++) write(`queries/${i}.sql`, sql("same"));
  commit();
  const { versions, missing } = read(dir);
  expect(missing).toBeUndefined();
  expect(versions.get(sourceHash(sql("same")))?.files).toHaveLength(2000);
});

test("leaves out files that are not queries of the project", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  write("fixtures/example.sql", sql("one"));
  write("fixtures/moved in.sql", "SELECT 'moved in'\n");
  write("queries/moved out.sql", "SELECT 'something else entirely'\n");
  commit();
  git("mv", "fixtures/moved in.sql", "queries/moved in.sql");
  git("mv", "queries/moved out.sql", "fixtures/moved out.sql");
  commit();
  const { versions } = read(dir);
  expect([...versions.values()].map((v) => v.files).sort()).toEqual([
    ["queries/a.sql"],
    ["queries/moved in.sql"],
    ["queries/moved out.sql"],
  ]);
});

test("does not mix up a deleted file with one that took its name", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("rm", "-q", "queries/a.sql");
  commit();
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  git("mv", "queries/a.sql", "queries/c.sql");
  commit();
  const { versions } = read(dir);
  expect(versions.get(sourceHash(sql("one")))?.files).toEqual([
    "queries/a.sql",
  ]);
  expect(
    versions.get(sourceHash("SELECT 'something else entirely'\n"))?.files,
  ).toEqual(["queries/c.sql"]);
});

test("keeps the versions from before a file moved into the project", () => {
  const { dir, git, write, commit } = repository();
  write("old place/a.sql", sql("one"));
  commit();
  write("old place/a.sql", sql("two"));
  commit();
  git("mv", "old place", "queries");
  commit();
  const { versions } = read(dir);
  for (const name of ["one", "two"])
    expect(versions.get(sourceHash(sql(name)))?.files).toEqual([
      "queries/a.sql",
    ]);
});

test("treats a path as one file, also when it was deleted for a while", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("rm", "-q", "queries/a.sql");
  commit();
  write("queries/a.sql", "SELECT 'something else entirely'\n");
  commit();
  const { versions } = read(dir);
  expect([...versions.values()].map((v) => v.files)).toEqual([
    ["queries/a.sql"],
    ["queries/a.sql"],
  ]);
});
