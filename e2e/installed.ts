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
import {
  artifactsFor,
  root,
  npm,
  json,
  manifest,
} from "../scripts/packages.ts";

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
  "tsrs",
  manifest(root).devDependencies.tsrs,
  "Rolldown",
  manifest(import.meta.dirname).devDependencies.rolldown,
);
console.time("pack");
const artifacts = artifactsFor(temp);
console.timeEnd("pack");
const { dependencies, devDependencies } = manifest(import.meta.dirname);
const tools = manifest(root).devDependencies;
for (const app of ["promise", "consumer", "production", "effect-production"]) {
  const dir = join(temp, app);
  mkdirSync(dir);
  const runtime = {
    clickbox: artifacts.clickbox,
    "@clickhouse/client": dependencies["@clickhouse/client"],
  };
  const production = app.endsWith("production");
  json(join(dir, "package.json"), {
    private: true,
    type: "module",
    dependencies:
      app === "consumer" || app === "effect-production"
        ? {
            ...runtime,
            effect: dependencies.effect,
          }
        : runtime,
    ...(!production && {
      devDependencies: {
        "clickbox-cli": artifacts["clickbox-cli"],
        tsrs: tools.tsrs,
        "@types/node": tools["@types/node"],
        rolldown: devDependencies.rolldown,
      },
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
    execute(join(dev, ".bin/tsrs"), [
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
      ...globSync(
        app === "production"
          ? "node_modules/clickbox/src/**/*.d.ts"
          : "node_modules/clickbox/**/*.d.ts",
        { cwd: dir },
      ),
    ]);
    const module = app === "production" ? "promise" : "consumer";
    cpSync(join(temp, module + "/out"), join(dir, "out"), { recursive: true });
    console.time("deployment");
    node(["out/" + module + ".mjs"], true);
    console.timeEnd("deployment");
    continue;
  }
  for (const name of Object.keys(artifacts)) checkExports(dir, name);
  const contracts =
    app === "promise"
      ? ["contracts.ts", "testing-consumer.ts"]
      : ["contracts.ts", "effect-contracts.ts"];
  for (const file of [
    "build.ts",
    "packaging/boundary.ts",
    "queries",
    "commands",
    "migrations",
    "without-effect.ts",
    "testing",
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
  execute(join(dir, "node_modules/.bin/tsrs"), [
    "--runExternalCode",
    "--noEmit",
  ]);
  console.timeEnd(app + " compile");
  node(
    app === "promise"
      ? [
          "--import",
          "./without-effect.ts",
          "--import",
          "clickbox-cli/register",
          "testing-consumer.ts",
        ]
      : [
          "--input-type=module",
          "-e",
          'import {TestServer} from "clickbox/testing/effect"; TestServer.layer()',
        ],
  );
  console.time(app + " runtime");
  node(
    [
      ...(app === "promise" ? ["--import", "./without-effect.ts"] : []),
      "--import",
      "clickbox-cli/register",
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
  dependencies: { "clickbox-cli": artifacts["clickbox-cli"] },
});
npm(standalone, "install", "--prefer-offline");
const bin = join(standalone, "node_modules/.bin/clickbox");
assert.equal(
  realpathSync(bin),
  realpathSync(join(standalone, "node_modules/clickbox-cli/dist/index.js")),
);
for (const folder of ["migrations", "queries", "commands"])
  cpSync(join(import.meta.dirname, folder), join(standalone, folder), {
    recursive: true,
  });
json(join(standalone, "tsconfig.json"), { compilerOptions: { strict: true } });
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
const live = execFileSync(bin, ["check", "--live", "--json", "queries"], {
  cwd: standalone,
  env: { ...process.env, CLICKBOX_URL: url },
  encoding: "utf8",
  timeout: 30000,
});
assert.equal(JSON.parse(live).mode, "live");
assert(!live.includes(url!));

// Compile a new application with exactly the configuration produced by init.
const onboarding = join(temp, "promise/new-app");
mkdirSync(onboarding);
json(join(onboarding, "package.json"), { private: true, type: "module" });
for (const folder of ["queries", "commands", "migrations", "promise.ts"])
  cpSync(join(import.meta.dirname, folder), join(onboarding, folder), {
    recursive: true,
  });
execFileSync(bin, ["init"], { cwd: onboarding });
execFileSync(
  join(temp, "promise/node_modules/.bin/tsrs"),
  ["--runExternalCode", "--noEmit"],
  { cwd: onboarding, stdio: "inherit", timeout: 30000 },
);
