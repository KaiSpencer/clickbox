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
import { history, parseLog } from "./history.ts";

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
  history(dir, (path) => /^(app\/)?queries\//.test(path));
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

test("names every file that had a text, also deleted ones", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("shared"));
  commit();
  write("queries/copy.sql", sql("shared"));
  commit();
  git("rm", "-q", "queries/copy.sql");
  commit();
  const { versions, names } = read(dir);
  expect(versions.get(sourceHash(sql("shared")))?.files).toEqual([
    "queries/a.sql",
    "queries/copy.sql",
  ]);
  expect(names.has("queries/copy.sql")).toBe(true);
});

test.each(["merge", "squash", "rebase"])("names what a %s brought", (way) => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "feature");
  write("queries/a.sql", sql("draft"));
  commit();
  git("mv", "queries/a.sql", "queries/b.sql");
  write("queries/b.sql", sql("two"));
  commit();
  git("checkout", "-q", "main");
  write("queries/other.sql", "SELECT 'something else entirely'\n");
  commit();
  if (way === "merge") git("merge", "-q", "--no-ff", "feature");
  else if (way === "squash") {
    git("merge", "-q", "--squash", "feature");
    commit();
  } else {
    git("rebase", "-q", "main", "feature");
    git("checkout", "-q", "main");
    git("merge", "-q", "--ff-only", "feature");
  }
  const { versions } = read(dir);
  const version = (name: string) => versions.get(sourceHash(sql(name)));
  expect(version("one")?.files).toEqual(["queries/b.sql"]);
  expect(version("two")?.files).toEqual(["queries/b.sql"]);
  // Only a rebase keeps the steps in between.
  expect(version("draft")?.files).toEqual(
    way === "rebase" ? ["queries/b.sql"] : undefined,
  );
  const place = (name: string) => version(name)!.places.get("queries/b.sql")!;
  expect(place("one").last).toBeLessThan(place("two").first);
});

test("does not look at other branches", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("checkout", "-q", "-b", "other");
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/b.sql", sql("two"));
  commit();
  git("checkout", "-q", "main");
  const { versions, names, missing } = read(dir);
  expect([...versions]).toMatchObject([
    [sourceHash(sql("one")), { files: ["queries/a.sql"] }],
  ]);
  expect(names.has("queries/b.sql")).toBe(false);
  expect(missing).toBeUndefined();
});

test("goes by the order of commits, not by their times", () => {
  // Every commit appears to be older than the one before it.
  const { dir, write, commit } = repository(-100);
  for (const name of ["one", "two", "three"]) {
    write("queries/a.sql", sql(name));
    commit();
  }
  const { versions } = read(dir);
  expect(
    ["one", "two", "three"].map(
      (name) =>
        versions.get(sourceHash(sql(name)))!.places.get("queries/a.sql")!.first,
    ),
  ).toEqual([1, 2, 3]);
});

test("follows a name that was used twice", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  for (const [from, to] of ["ab", "bc"]) {
    git("mv", `queries/${from}.sql`, `queries/${to}.sql`);
    commit();
  }
  write("queries/b.sql", "SELECT 'something else entirely'\n");
  commit();
  git("mv", "queries/b.sql", "queries/d.sql");
  commit();
  const { versions } = read(dir);
  expect(versions.get(sourceHash(sql("one")))?.files).toEqual([
    "queries/c.sql",
  ]);
  expect(
    versions.get(sourceHash("SELECT 'something else entirely'\n"))?.files,
  ).toEqual(["queries/d.sql"]);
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
  const full = record + "\0" + record;
  expect(parseLog(full)).toHaveLength(2);
  expect(parseLog(full.slice(0, -3))).toEqual([
    { old: "a".repeat(40), blob: "b".repeat(40), path: "q/a.sql" },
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

test("follows a file that was deleted and put back", () => {
  const { dir, git, write, commit } = repository();
  for (const name of ["one", "two"]) {
    write("queries/a.sql", sql(name));
    commit();
  }
  git("rm", "-q", "queries/a.sql");
  commit();
  git("revert", "--no-edit", "HEAD");
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  const { versions } = read(dir);
  for (const name of ["one", "two"])
    expect(versions.get(sourceHash(sql(name)))?.files).toEqual([
      "queries/b.sql",
    ]);
});

test("keeps a file together that was renamed and then left the project", () => {
  const { dir, git, write, commit } = repository();
  write("queries/a.sql", sql("one"));
  commit();
  git("mv", "queries/a.sql", "queries/b.sql");
  commit();
  write("queries/b.sql", sql("two"));
  commit();
  write("fixtures/other.sql", "SELECT 0\n");
  git("mv", "queries/b.sql", "fixtures/b.sql");
  commit();
  const { versions } = read(dir);
  for (const name of ["one", "two"])
    expect(versions.get(sourceHash(sql(name)))?.files).toEqual([
      "queries/b.sql",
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
