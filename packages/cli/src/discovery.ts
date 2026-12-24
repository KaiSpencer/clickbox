import { existsSync, globSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  matchesGlob,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { inside, mapperProject, sourceError } from "@clickbox/analyzer/project";

export class InputError extends Error {}
export class NoQueries extends InputError {}
/** The TypeScript config of the project has no entry for Clickbox. */
export class MissingEntry extends InputError {}
export const display = (root: string, file: string) =>
  relative(root, file).split(sep).join("/") || ".";

export function project(
  input?: string,
  explicitPaths = false,
  cwd = process.cwd(),
) {
  const path = resolve(cwd, input ?? ".");
  if (!existsSync(path))
    throw new InputError("Project does not exist: " + path);
  const directory = statSync(path).isDirectory();
  const root = directory ? path : dirname(path);
  const file = directory ? join(root, "tsconfig.json") : path;
  let found =
    input === undefined
      ? mapperProject(root)
      : existsSync(file)
        ? mapperProject(root, file)
        : undefined;
  if (found?.invalidSource) throw new InputError(sourceError);
  if (explicitPaths && input === undefined && !found?.directory)
    found = undefined;
  if (found && !found.directory)
    throw new MissingEntry(
      `Expected clickbox-cli in ${found.path}. ` +
        // init edits no other file.
        (basename(found.path) === "tsconfig.json"
          ? "To add it, run clickbox init in the directory of that file."
          : 'Add { "package": "clickbox-cli", "extensions": [".sql"] } to its contentMappers.'),
    );
  return {
    root: found ? dirname(found.path) : root,
    config: found?.path,
    migrations: found?.directory ?? join(root, "migrations"),
    patterns: found?.config,
    source: found?.source,
  };
}

/** Whether a file is not an application query, such as a migration. */
function ignores(
  { root, config, migrations }: ReturnType<typeof project>,
  benchmarks = "benchmarks",
) {
  return (file: string) =>
    (process.env.CLICKBOX_SCHEMA !== undefined &&
      resolve(config ? dirname(config) : root, process.env.CLICKBOX_SCHEMA) ===
        file) ||
    inside(migrations, file) ||
    inside(resolve(root, benchmarks), file) ||
    ["schema", "external", "backfills", "seed"].some((name) =>
      inside(join(dirname(migrations), name), file),
    ) ||
    file
      .split(sep)
      .some((part) =>
        ["node_modules", "bower_components", "jspm_packages", ".git"].includes(
          part,
        ),
      );
}

/** The globs that select the SQL files of a project, relative to its root. */
function globs(patterns: ReturnType<typeof project>["patterns"]) {
  return {
    include: (
      patterns?.include ??
      (patterns?.files ? [] : [patterns ? "**/*.sql" : "queries/**/*.sql"])
    ).map((pattern) =>
      !/[?*]/.test(basename(pattern)) && !extname(pattern)
        ? join(pattern, "**/*.sql")
        : pattern,
    ),
    exclude: [
      "**/node_modules/**",
      "**/.git/**",
      ...(patterns?.exclude ?? []).flatMap((p) => [p, p + "/**"]),
    ],
  };
}

/** Whether `discover` would select a file with this name, if it existed. */
export function selects(
  target: ReturnType<typeof project>,
  benchmarks?: string,
) {
  const { root, patterns } = target;
  const ignored = ignores(target, benchmarks);
  const normal = (path: string) => posix.normalize(path.split(sep).join("/"));
  const { include, exclude } = globs(patterns);
  const included = include.map(normal);
  const excluded = exclude.map(normal);
  const files = new Set((patterns?.files ?? []).map(normal));
  return (name: string) =>
    name.endsWith(".sql") &&
    !ignored(resolve(root, name)) &&
    (files.has(name) ||
      (included.some((glob) => matchesGlob(name, glob)) &&
        !excluded.some((glob) => matchesGlob(name, glob))));
}

export function discover(
  target: ReturnType<typeof project>,
  paths: string[],
  benchmarks?: string,
) {
  const { root, patterns } = target;
  const files = new Set<string>();
  const ignored = ignores(target, benchmarks);
  function add(file: string) {
    if (
      ignored(file) ||
      !file.endsWith(".sql") ||
      !statSync(file, { throwIfNoEntry: false })?.isFile()
    )
      throw new InputError(
        "Expected an application SQL file: " + display(root, file),
      );
    files.add(file);
  }
  function scan(cwd: string, pattern: string, exclude: string[] = []) {
    for (const name of globSync(pattern, { cwd, exclude })) {
      const file = resolve(cwd, name);
      if (file.endsWith(".sql") && !ignored(file) && statSync(file).isFile())
        files.add(file);
    }
  }
  if (paths.length) {
    for (const name of paths) {
      if (!name) throw new InputError("Expected a file or directory");
      const file = resolve(name);
      if (
        !ignored(file) &&
        statSync(file, { throwIfNoEntry: false })?.isDirectory()
      )
        scan(file, "**/*.sql", ["**/node_modules/**", "**/.git/**"]);
      else add(file);
    }
  } else {
    for (const name of patterns?.files ?? [])
      if (name.endsWith(".sql") && !ignored(resolve(root, name)))
        add(resolve(root, name));
    const { include, exclude } = globs(patterns);
    for (const pattern of include) scan(root, pattern, exclude);
  }
  if (!files.size)
    throw new NoQueries(
      "No SQL files selected. Check the project or specify SQL paths.",
    );
  return [...files].sort();
}
