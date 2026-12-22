import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { execGit, repository } from "../git.ts";

const migration = /^\d{14}_[a-z0-9_]+$/;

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
  const names = execGit(repo, ["ls-files", "-z"], { env }).split("\0");

  // The branch can move its migrations, and the old configuration is code that
  // must not run. Recognize them by project ID, then by path, then by name.
  function locate() {
    const current = inside(migrations);
    const marker = join(migrations, ".clickbox.json");
    const id = existsSync(marker)
      ? projectId(readFileSync(marker, "utf8"))
      : undefined;
    const same = names.filter(
      (name) =>
        id !== undefined &&
        name.endsWith("/.clickbox.json") &&
        projectId(execGit(repo, ["show", commit + ":" + name])) === id,
    );
    if (same.length) {
      const found = same.map((name) => dirname(name));
      return found.includes(current) ? current : found[0]!;
    }
    if (names.some((name) => name.startsWith(current + "/"))) return current;
    const own = new Set(
      existsSync(migrations)
        ? readdirSync(migrations).filter((name) => migration.test(name))
        : [],
    );
    const shared = names.find((name) => own.has(name.split("/").at(-2) ?? ""));
    return shared ? dirname(dirname(shared)) : current;
  }
  const history = locate();
  const parent = dirname(history) === "." ? "" : dirname(history) + "/";
  const project = inside(root) && inside(root) + "/";
  const wanted = names.filter(
    (name) =>
      // Migration directories also hold a project ID and backfill requirements.
      name.startsWith(history + "/") ||
      (name.endsWith(".sql") &&
        (name.startsWith(project) || name.startsWith(parent))),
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
