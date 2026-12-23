import { isUtf8 } from "node:buffer";
import {
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { execGit, repository } from "../git.ts";
import { isMigration } from "./history.ts";

function projectId(text: string): unknown {
  try {
    return JSON.parse(text).id;
  } catch {
    return undefined;
  }
}

/**
 * Write the SQL of a commit under `directory` without touching the checkout or
 * its index. Returns where a path of the checkout is in that copy, and where
 * the commit kept the migrations.
 */
export function checkoutSql(
  root: string,
  migrations: string,
  commit: string,
  directory: string,
) {
  const repo = repository(root);
  const inside = (file: string) => {
    const name = relative(repo, file).split(sep).join("/");
    if (name === ".." || name.startsWith("../"))
      throw Error("Expected " + file + " inside the repository " + repo);
    return name;
  };
  const env = { GIT_INDEX_FILE: join(directory, "index") };
  // Even a temporary index runs the hooks and the file monitor of a repository.
  const git = (args: string[], input?: string) =>
    execGit(
      repo,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      { env, input },
    );
  const files = join(directory, "files");
  mkdirSync(files, { recursive: true });
  git(["read-tree", commit]);
  // Each file by its path, with the hash of its content.
  const blobs = new Map(
    git(["ls-files", "-s", "-z"])
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        // A name can contain tabs too.
        const tab = entry.indexOf("\t");
        return [entry.slice(tab + 1), entry.split(" ")[1]!];
      }),
  );
  const names = [...blobs.keys()];
  const idOf = (history: string) => {
    const name = history + "/.clickbox.json";
    return blobs.has(name)
      ? projectId(git(["show", commit + ":" + name]))
      : undefined;
  };

  // Whether the commit had migrations there.
  const held = (history: string) =>
    names.some(
      (name) =>
        name.startsWith(history + "/") &&
        isMigration(name.slice(history.length + 1).split("/")[0]!),
    );
  // A directory that still has migrations belongs to another project.
  const remains = (history: string) =>
    globSync("*/*.sql", { cwd: join(repo, history) }).some((file) =>
      isMigration(dirname(file)),
    );

  // The branch can move its migrations, and the old configuration is code that
  // must not run. Recognize them by project ID, then by path, then by content.
  function locate() {
    const current = inside(migrations);
    const marker = join(migrations, ".clickbox.json");
    const id = existsSync(marker)
      ? projectId(readFileSync(marker, "utf8"))
      : undefined;
    if (id !== undefined) {
      const same = names
        .filter((name) => name.endsWith("/.clickbox.json"))
        .map((name) => dirname(name))
        .filter((history) => idOf(history) === id);
      if (same.includes(current)) return current;
      const from = same.find(
        (history) =>
          held(history) &&
          !remains(history) &&
          !existsSync(join(repo, history, ".clickbox.json")),
      );
      if (from !== undefined) return from;
    }
    // The new place can already hold other files.
    if (held(current)) return current;
    const own = globSync("*/*.sql", { cwd: migrations }).filter((file) =>
      isMigration(dirname(file)),
    );
    if (!own.length) return current;
    const directories = new Set(own.map((file) => dirname(file)));
    const contents = new Set(
      git(
        ["hash-object", "--stdin-paths"],
        own.map((file) => join(migrations, file)).join("\n"),
      ).split("\n"),
    );
    const moved = names.find((name) => {
      const directory = name.split("/").at(-2) ?? "";
      if (!name.endsWith(".sql") || !isMigration(directory)) return false;
      if (!directories.has(directory) && !contents.has(blobs.get(name)!))
        return false;
      return !remains(dirname(dirname(name)));
    });
    return moved ? dirname(dirname(moved)) : current;
  }
  const history = locate();
  // Queries can be anywhere in the repository. Migration directories also hold
  // a project ID and backfill requirements, and jobs a description.
  const jobs = join(dirname(history), "backfills").split(sep).join("/") + "/";
  const seeds = join(dirname(history), "seed").split(sep).join("/") + "/";
  const wanted = names.filter(
    (name) =>
      name.endsWith(".sql") ||
      name.startsWith(history + "/") ||
      name.startsWith(jobs),
  );
  // This applies the filters of the user's Git, like any checkout. Without them
  // LFS and git-crypt files would differ from the working tree.
  git(
    ["checkout-index", "-q", "-z", "--stdin", "--prefix=" + files + "/"],
    wanted.join("\0"),
  );
  // The branch can repair a file that is not UTF-8. Databases ran what earlier
  // versions read in it, so compare with that. Only write files of this copy,
  // because a link can lead anywhere.
  const stray = new Set<string>();
  for (const name of wanted) {
    const file = join(files, name);
    if (!name.endsWith(".sql") || !existsSync(file) || !statSync(file).isFile())
      continue;
    const bytes = readFileSync(file);
    if (isUtf8(bytes)) continue;
    const text = bytes.toString("utf8");
    stray.add(text);
    rmSync(file);
    writeFileSync(file, text);
  }
  return {
    at: (file: string) => join(files, inside(file)),
    migrations: join(files, history),
    /** The text of the ones that were not UTF-8. */
    stray,
    /** The SQL files that the checkout no longer has, without sample data. */
    gone: () =>
      names
        .filter(
          (name) =>
            name.endsWith(".sql") &&
            !name.startsWith(seeds) &&
            !existsSync(join(repo, name)),
        )
        .map((name) => join(files, name))
        .filter((file) => existsSync(file))
        .map((file) => readFileSync(file, "utf8")),
  };
}

// What Clickbox reads of a project, by its path in there. Every byte is one
// character, so that a copy still has the ones that are not UTF-8.
function projectFiles(migrations: string) {
  const files = new Map<string, string>();
  for (const [part, directory] of [
    ["migrations", migrations],
    ["external", join(dirname(migrations), "external")],
    ["backfills", join(dirname(migrations), "backfills")],
  ] as const) {
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory, {
      recursive: true,
      encoding: "utf8",
    })) {
      const file = join(directory, name);
      if (/\.(sql|json)$/.test(name) && statSync(file).isFile())
        files.set(join(part, name), readFileSync(file, "latin1"));
    }
  }
  return files;
}

/**
 * Write the migrations, external tables and backfill jobs of a branch as they
 * are after merging its base branch. A file that both changed stays as the
 * branch has it. Returns undefined when the base branch brings nothing.
 */
export function mergeProject(
  sides: { base: string; own: string; tip: string },
  directory: string,
) {
  const base = projectFiles(sides.base);
  const own = projectFiles(sides.own);
  const tip = projectFiles(sides.tip);
  const brought = [...new Set([...base.keys(), ...tip.keys()])].filter(
    (name) =>
      own.get(name) === base.get(name) && tip.get(name) !== base.get(name),
  );
  if (!brought.length) return undefined;
  for (const name of brought) {
    const text = tip.get(name);
    if (text === undefined) own.delete(name);
    else own.set(name, text);
  }
  const migrations = join(directory, "migrations");
  mkdirSync(migrations, { recursive: true });
  for (const [name, text] of own) {
    const file = join(directory, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "latin1");
  }
  return migrations;
}
