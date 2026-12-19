import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const root = join(import.meta.dirname, "../..");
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

export function pack(temp: string) {
  const packages = [
    "clickbox",
    "effect",
    "mapper",
    "core",
    "analyzer",
    "migrations",
    "lsp",
    "cli",
  ].map((pkg) => {
    const source = join(root, "packages", pkg);
    const data = manifest(source);
    if (typeof data.exports === "string") data.exports = { ".": data.exports };
    return { source, data, dir: join(temp, "artifacts", pkg) };
  });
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
      "packages",
      "--outDir",
      join(temp, "artifacts"),
      ...packages
        .filter(({ data }) => !data.bin?.clickbox)
        .flatMap(({ source, data }) =>
          Object.values<string>(data.exports).map((path) => join(source, path)),
        ),
    ],
    { cwd: root, stdio: "inherit" },
  );

  // Nub has already built the pinned Git dependency. Package its prepared
  // assets without running prepare again or installing its build toolchain.
  const wasm = join(temp, "parser");
  mkdirSync(wasm);
  const parser = join(
    root,
    "packages/core/node_modules/@clickhouse/wasm-parser",
  );
  const metadata = manifest(parser);
  for (const file of metadata.files)
    cpSync(join(parser, file), join(wasm, file), { recursive: true });
  delete metadata.scripts;
  json(join(wasm, "package.json"), metadata);
  const tarball = (dir: string) =>
    "file:" + join(dir, npm(dir, "pack", "--silent"));
  const overrides: Record<string, string> = { [metadata.name]: tarball(wasm) };
  for (const { source, data, dir } of packages) {
    data.version = "0.0.0-test";
    for (const [name, spec] of Object.entries(data.dependencies))
      if (spec === "workspace:*") data.dependencies[name] = data.version;
    for (const [name, path] of Object.entries<string>(data.exports))
      data.exports[name] = path.replace(/\.ts$/, ".js");
    if (data.typescript?.contentMapper || data.bin?.clickbox)
      cpSync(join(source, "dist"), join(dir, "dist"), { recursive: true });
    json(join(dir, "package.json"), data);
    overrides[data.name] = tarball(dir);
  }
  const { "@clickbox/cli": cli, "@clickbox/lsp": lsp, ...runtime } = overrides;
  return { overrides: runtime, cli, lsp };
}
