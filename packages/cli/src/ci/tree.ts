import { existsSync, globSync, mkdirSync, readFileSync } from "node:fs";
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
  const files = join(directory, "files");
  mkdirSync(files, { recursive: true });
  execGit(repo, ["read-tree", commit], { env });
  // Each file by its path, with the hash of its content.
  const blobs = new Map(
    execGit(repo, ["ls-files", "-s", "-z"], { env })
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [info, name] = entry.split("\t") as [string, string];
        return [name, info.split(" ")[1]!];
      }),
  );
  const names = [...blobs.keys()];
  const idOf = (history: string) => {
    const name = history + "/.clickbox.json";
    return blobs.has(name)
      ? projectId(execGit(repo, ["show", commit + ":" + name]))
      : undefined;
  };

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
      if (same.length) return same.includes(current) ? current : same[0]!;
    }
    if (names.some((name) => name.startsWith(current + "/"))) return current;
    const own = globSync("*/*.sql", { cwd: migrations }).filter((file) =>
      isMigration(dirname(file)),
    );
    if (!own.length) return current;
    const directories = new Set(own.map((file) => dirname(file)));
    const contents = new Set(
      execGit(repo, ["hash-object", "--stdin-paths"], {
        input: own.map((file) => join(migrations, file)).join("\n"),
      }).split("\n"),
    );
    const moved = names.find((name) => {
      const directory = name.split("/").at(-2) ?? "";
      if (!name.endsWith(".sql") || !isMigration(directory)) return false;
      if (!directories.has(directory) && !contents.has(blobs.get(name)!))
        return false;
      // A directory that is still there belongs to another project, and so does
      // one with another ID.
      const history = dirname(dirname(name));
      return (
        !globSync("*/*.sql", { cwd: join(repo, history) }).some((file) =>
          isMigration(dirname(file)),
        ) &&
        (id === undefined || (idOf(history) ?? id) === id)
      );
    });
    return moved ? dirname(dirname(moved)) : current;
  }
  const history = locate();
  // Queries can be anywhere in the repository. Migration directories also hold
  // a project ID and backfill requirements.
  const wanted = names.filter(
    (name) => name.endsWith(".sql") || name.startsWith(history + "/"),
  );
  execGit(
    repo,
    ["checkout-index", "-q", "-z", "--stdin", "--prefix=" + files + "/"],
    { env, input: wanted.join("\0") },
  );
  return {
    at: (file: string) => join(files, inside(file)),
    migrations: join(files, history),
  };
}
