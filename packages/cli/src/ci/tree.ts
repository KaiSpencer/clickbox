import { mkdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { execGit, repository } from "../git.ts";

/**
 * Write the SQL of a commit under `directory` without touching the checkout or
 * its index. Returns where a path of the checkout is in that copy.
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
  // Migration directories also hold a project ID and backfill requirements.
  const history = inside(migrations) + "/";
  const project = inside(root);
  const names = execGit(repo, ["ls-files", "-z"], { env })
    .split("\0")
    .filter(
      (name) =>
        name.startsWith(history) ||
        (name.endsWith(".sql") &&
          (!project ||
            name.startsWith(project + "/") ||
            name.startsWith(inside(dirname(migrations)) + "/"))),
    );
  execGit(
    repo,
    ["checkout-index", "-q", "-z", "--stdin", "--prefix=" + files + "/"],
    { env, input: names.join("\0") },
  );
  return (file: string) => join(files, inside(file));
}
