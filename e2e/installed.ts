import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { checkExports, checkInstall } from "./packaging/checks.ts";
import {
  globSync,
  mkdirSync,
  cpSync,
  realpathSync,
  readFileSync,
} from "node:fs";
import { pack, root, npm, json, manifest } from "./packaging/pack.ts";

const temp = process.argv[2]!;
const url = process.env.CLICKBOX_URL;
for (const key of [
  "CLICKBOX_URL",
  "CLICKBOX_E2E_URL",
  "NODE_PATH",
  "NODE_OPTIONS",
  "CLICKBOX_TRACE_DIR",
])
  delete process.env[key];
if (realpathSync(temp).startsWith(realpathSync(root) + "/"))
  throw Error("Expected a temporary directory outside the workspace");
console.log(
  "Node",
  process.version,
  "TypeScript",
  manifest(root).devDependencies.typescript,
  "Rolldown",
  manifest(import.meta.dirname).devDependencies.rolldown,
);
console.time("pack");
const { overrides, cli, lsp } = pack(temp);
console.timeEnd("pack");
const { dependencies, devDependencies } = manifest(import.meta.dirname);
const tools = manifest(root).devDependencies;
for (const app of ["promise", "consumer", "production"]) {
  const dir = join(temp, app);
  mkdirSync(dir);
  const runtime = {
    clickbox: overrides.clickbox,
    "@clickhouse/client": dependencies["@clickhouse/client"],
  };
  const production = app === "production";
  json(join(dir, "package.json"), {
    private: true,
    type: "module",
    dependencies:
      app === "consumer"
        ? {
            ...runtime,
            "@clickbox/effect": overrides["@clickbox/effect"],
            effect: dependencies.effect,
          }
        : runtime,
    ...(!production && {
      devDependencies: {
        "@clickbox/mapper": overrides["@clickbox/mapper"],
        typescript: tools.typescript,
        "@types/node": tools["@types/node"],
        rolldown: devDependencies.rolldown,
      },
      overrides,
    }),
  });
  console.time(app);
  npm(
    dir,
    "install",
    ...(app === "promise" ? [] : ["--prefer-offline"]),
    ...(production ? ["--omit=dev"] : []),
  );
  console.timeEnd(app);

  checkInstall(dir, app);
  const execute = (cmd: string, args: string[], runtime = false) =>
    execFileSync(cmd, args, {
      cwd: dir,
      stdio: "inherit",
      env: runtime ? { ...process.env, CLICKBOX_URL: url } : process.env,
      timeout: 30000,
    });
  const node = (args: string[], runtime = false) =>
    execute(process.execPath, args, runtime);
  if (production) {
    const dev = join(temp, "promise/node_modules");
    execute(join(dev, ".bin/tsc"), [
      "--ignoreConfig",
      "--module",
      "nodenext",
      "--types",
      "node",
      "--typeRoots",
      join(dev, "@types"),
      "--strict",
      "--target",
      "esnext",
      "--noEmit",
      ...globSync("node_modules/clickbox/**/*.d.ts", { cwd: dir }),
    ]);
    cpSync(join(temp, "promise/out"), join(dir, "out"), { recursive: true });
    console.time("deployment");
    node(["out/promise.mjs"], true);
    console.timeEnd("deployment");
    continue;
  }
  for (const name of Object.keys(overrides)) {
    if (
      name === "@clickhouse/wasm-parser" ||
      (app === "promise" && name === "@clickbox/effect")
    )
      continue;
    checkExports(dir, name);
  }
  const contracts =
    app === "promise"
      ? ["contracts.ts"]
      : ["contracts.ts", "effect-contracts.ts"];
  for (const file of [
    "build.ts",
    "packaging/boundary.ts",
    "queries",
    "commands",
    "migrations",
    "without-effect.ts",
    app + ".ts",
    ...contracts,
  ])
    cpSync(join(import.meta.dirname, file), join(dir, file), {
      recursive: true,
    });
  json(join(dir, "tsconfig.json"), {
    compilerOptions: {
      target: "ESNext",
      module: "Preserve",
      allowImportingTsExtensions: true,
      types: ["node"],
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: true,
      noEmit: true,
    },
    contentMappers: JSON.parse(
      readFileSync(join(import.meta.dirname, "tsconfig.json"), "utf8"),
    ).contentMappers,
    include: [app + ".ts", ...contracts, "queries/**/*.sql"],
  });
  console.time(app + " bundle");
  node(["build.ts", "out", app]);
  console.timeEnd(app + " bundle");
  console.time(app + " compile");
  execute(join(dir, "node_modules/.bin/tsc"), [
    "--runExternalCode",
    "--noEmit",
  ]);
  console.timeEnd(app + " compile");
  console.time(app + " runtime");
  node(
    [
      ...(app === "promise" ? ["--import", "./without-effect.ts"] : []),
      "--import",
      "@clickbox/mapper/register",
      app + ".ts",
    ],
    true,
  );
  node(["out/" + app + ".mjs"], true);
  console.timeEnd(app + " runtime");
}

// Install only the CLI in a standalone project. No mapper, tsconfig or
// workspace module resolution should be required to run the npm bin.
const standalone = join(temp, "standalone");
mkdirSync(standalone);
json(join(standalone, "package.json"), {
  private: true,
  dependencies: { "@clickbox/cli": cli },
  overrides: { ...overrides, "@clickbox/lsp": lsp },
});
npm(standalone, "install", "--prefer-offline");
const bin = join(standalone, "node_modules/.bin/clickbox");
assert.equal(
  realpathSync(bin),
  realpathSync(join(standalone, "node_modules/@clickbox/cli/dist/index.js")),
);
for (const folder of ["migrations", "queries", "commands"])
  cpSync(join(import.meta.dirname, folder), join(standalone, folder), {
    recursive: true,
  });
const output = execFileSync(bin, ["check", "--json", "queries", "commands"], {
  cwd: standalone,
  encoding: "utf8",
  timeout: 30000,
});
assert.deepEqual(JSON.parse(output), {
  version: 1,
  mode: "offline",
  project: null,
  checked: globSync(["queries/**/*.sql", "commands/**/*.sql"], {
    cwd: standalone,
  }).length,
  errors: 0,
  diagnostics: [],
});
