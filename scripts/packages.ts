import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const root = join(import.meta.dirname, "..");
export function manifest(dir: string) {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
}
export function json(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2));
}
export function npm(cwd: string, ...args: string[]) {
  return execFileSync(
    "npm",
    [
      ...args,
      "--ignore-scripts",
      "--no-fund",
      "--no-audit",
      "--fetch-retries=1",
    ],
    { cwd, encoding: "utf8", timeout: 90000 },
  ).trim();
}

export const output = join(root, "dist/packages");
export const names = ["clickbox", "cli"];
function build(temp: string) {
  const packages = names.map((pkg) => {
    const source = join(root, "packages", pkg);
    return { pkg, source, data: manifest(source), dir: join(temp, pkg) };
  });
  const version = manifest(join(root, "packages/clickbox")).version;
  rmSync(temp, { recursive: true, force: true });
  execFileSync(
    join(root, "node_modules/.bin/tsrs"),
    [
      "--ignoreConfig",
      "--types",
      "node",
      "--module",
      "preserve",
      "--target",
      "esnext",
      "--strict",
      "--skipLibCheck",
      "--declaration",
      "--rewriteRelativeImportExtensions",
      "--rootDir",
      join(root, "packages"),
      "--outDir",
      temp,
      ...Object.values<string>(
        manifest(join(root, "packages/clickbox")).exports,
      ).map((file) => join(root, "packages/clickbox", file)),
      join(root, "packages/mapper/src/plugin.ts"),
      join(root, "packages/mapper/src/index.ts"),
    ],
    { cwd: root, stdio: "inherit" },
  );

  for (const { pkg, source, data, dir } of packages) {
    if (data.version !== version) throw Error("Version mismatch " + pkg);
    const tooling = pkg === "cli";
    if (tooling) {
      cpSync(join(source, "dist"), join(dir, "dist"), { recursive: true });
      for (const [src, dest] of [
        ["plugin", "plugin"],
        ["index", "register"],
      ])
        cpSync(
          join(temp, "mapper/src/" + src + ".d.ts"),
          join(dir, "dist/" + dest + ".d.ts"),
        );
    }
    const exports = Object.fromEntries(
      Object.entries<string>(data.exports).map(([key, path]) => {
        const base = tooling ? "./dist/" + key.slice(2) : path.slice(0, -3);
        return [key, { types: base + ".d.ts", default: base + ".js" }];
      }),
    );
    const { name, bin, typescript } = data;
    const metadata = {
      name,
      version,
      type: "module",
      license: "Apache-2.0",
      engines: { node: ">=24" },
      homepage: "https://clickbox.dev/",
      repository: {
        type: "git",
        url: "git+https://github.com/KaiSpencer/clickbox.git",
        directory: "packages/" + pkg,
      },
      publishConfig: { access: "public" },
      files: tooling ? ["dist"] : ["src", "effect"],
      bin,
      typescript,
      exports,
      dependencies: tooling
        ? {
            chdb: data.dependencies.chdb,
            "@clickhouse/lexer": data.dependencies["@clickhouse/lexer"],
          }
        : data.dependencies,
      peerDependencies: tooling
        ? {
            clickbox: version,
            rolldown:
              "^" +
              manifest(join(root, "packages/mapper")).devDependencies.rolldown,
          }
        : data.peerDependencies,
      peerDependenciesMeta: tooling
        ? { clickbox: { optional: true }, rolldown: { optional: true } }
        : data.peerDependenciesMeta,
    };
    json(join(dir, "package.json"), metadata);
    cpSync(join(root, "LICENSE"), join(dir, "LICENSE"));
    cpSync(join(source, "README.md"), join(dir, "README.md"));
  }
}
export function pack(temp: string) {
  build(temp);
  const artifacts: Record<string, string> = {};
  const inventory = [];
  for (const pkg of names) {
    const dir = join(temp, pkg);
    const [info] = JSON.parse(
      npm(dir, "pack", "--json", "--pack-destination", temp),
    );
    const metadata = manifest(dir);
    if (
      /workspace:|github:|file:/.test(JSON.stringify(metadata)) ||
      metadata.private ||
      metadata.scripts
    )
      throw Error("Invalid distribution manifest: " + pkg);
    for (const file of info.files) {
      if (
        file.path.endsWith(".d.ts") &&
        /@clickbox\/(core|analyzer|lsp|migrations)|workspace:/.test(
          readFileSync(join(dir, file.path), "utf8"),
        )
      )
        throw Error("Internal declaration import: " + file.path);
    }
    const path = join(temp, info.filename);
    const integrity =
      "sha512-" +
      createHash("sha512").update(readFileSync(path)).digest("base64");
    if (info.integrity !== integrity) throw Error("Integrity mismatch");
    const { name, version, size, unpackedSize, filename } = info;
    inventory.push({ name, version, size, unpackedSize, filename, integrity });
    artifacts[name] = "file:" + path;
  }
  json(join(temp, "inventory.json"), inventory);
  return artifacts;
}
if (import.meta.main) {
  if (process.argv[2] === "build") build(output);
  else if (process.argv[2] === "pack") pack(output);
  else throw Error("Expected build or pack");
}

export function artifactsAt(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const inventory = JSON.parse(
    readFileSync(join(dir, "inventory.json"), "utf8"),
  );
  if (inventory.length !== names.length)
    throw Error("Unexpected package count");
  for (const { filename, name, integrity, version } of inventory) {
    const path = join(dir, filename);
    if (
      filename !==
        name.replace("@", "").replace("/", "-") + "-" + version + ".tgz" ||
      integrity !==
        "sha512-" +
          createHash("sha512").update(readFileSync(path)).digest("base64")
    )
      throw Error("Invalid artifact " + name);
    result[name] = "file:" + path;
  }
  if (Object.keys(result).sort().join() !== "clickbox,clickbox-cli")
    throw Error("Incomplete release");
  return result;
}

// Reuse verified artifacts from CLICKBOX_ARTIFACTS, or pack the workspace.
export function artifactsFor(temp: string) {
  const dir = process.env.CLICKBOX_ARTIFACTS;
  return dir ? artifactsAt(dir) : pack(join(temp, "artifacts"));
}
