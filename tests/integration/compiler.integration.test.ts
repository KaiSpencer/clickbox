import { capture } from "./process.ts";
import { it, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { build, check, run, checkRejections } from "../../e2e/fixtures.ts";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { contracts } from "./native-contracts.ts";
import { ddl, cases } from "../../e2e/native/corpus.ts";

// docs/clients.md tells users to compute the same hash with shasum.
const hash = (sql: string) =>
  createHash("sha256").update(sql).digest("hex").slice(0, 16);

it.live("compiles exact and negative consumer types without a server", () =>
  run(check),
);
it.live("rejects invalid SQL at the fixture source", () => checkRejections());
it.live("Rolldown builds an isolated Promise bundle without credentials", () =>
  Effect.gen(function* () {
    const path = yield* build;
    const fs = yield* FileSystem.FileSystem;
    const bundle = yield* fs.readFileString(path);
    const sql = yield* fs.readFileString("e2e/queries/get_events.sql");
    expect(bundle).toContain(hash(sql.replaceAll("\r\n", "\n")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("Node loads SQL without resolving Effect", () =>
  run([
    "node",
    "--import",
    "./without-effect.ts",
    "--import",
    "clickbox-cli/register",
    "--input-type=module",
    "-e",
    "import './queries/get_events.sql'",
  ]),
);

it.live("Node loads SQL with the hash of its file, for each kind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({
      directory: resolve("e2e"),
      prefix: ".hash-",
    });
    const files = {
      "read.sql": "-- Read\nSELECT 1 AS n;\n",
      "windows.sql": "-- Read\r\nSELECT 1 AS n;\r\n",
      "write.sql": "INSERT INTO t (n) SELECT {n:UInt8}\n",
      "bulk.sql": "INSERT INTO t (n) FORMAT RowBinaryWithNamesAndTypes\n",
    };
    for (const [file, sql] of Object.entries(files))
      yield* fs.writeFileString(join(cwd, file), sql);
    const result = yield* capture(
      process.execPath,
      [
        "--import",
        "clickbox-cli/register",
        "--input-type=module",
        "-e",
        `import { Readable } from "node:stream";
        const sent = [];
        const send = async (request) => {
          sent.push(request.query_id.slice(0, 26));
          for await (const _ of request.values ?? []);
          return { stream: Readable.from(request.values ? [] : [Buffer.from("\\x01\\x01n\\x05UInt8")]) };
        };
        const client = { exec: send, command: send, query: async () => ({ json: async () => [{ name: "n", type: "UInt8", default_type: "" }] }) };
        const load = async (name) => (await import("./" + name + ".sql")).default;
        await (await load("read")).run(client, {});
        await (await load("windows")).run(client, {});
        await (await load("write")).execute(client, { n: 1 });
        await (await load("bulk")).insert(client, [{ n: 1 }]);
        console.log(JSON.stringify(sent));`,
      ],
      cwd,
      {},
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const tag = (sql: string) => "clickbox-" + hash(sql) + "-";
    const read = tag(files["read.sql"]);
    expect(JSON.parse(result.stdout)).toEqual([
      read,
      read,
      tag(files["write.sql"]),
      tag(files["bulk.sql"]),
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "compiles native imports against a standalone schema and shares join settings with the loader",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({
        directory: resolve("e2e"),
        prefix: ".native-",
      });
      const env = {
        CLICKBOX_URL: "",
        CLICKBOX_SCHEMA: "schema.sql",
        CLICKBOX_JOIN_USE_NULLS: "1",
        CLICKBOX_SAMPLES: '{"col":"id"}',
      };
      const write = (file: string, content: string) =>
        fs.writeFileString(join(cwd, file), content);
      yield* write("schema.sql", ddl.join(";\n"));
      yield* write(
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            module: "Preserve",
            target: "ESNext",
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            skipLibCheck: true,
            types: ["node"],
          },
          contentMappers: [{ package: "clickbox-cli", extensions: [".sql"] }],
          include: ["app.ts", "*.query.sql"],
        }),
      );
      for (const { name, sql } of cases) yield* write(name + ".query.sql", sql);
      yield* write("app.ts", contracts(cases));
      for (const [file, ...args] of [
        check,
        [
          process.execPath,
          resolve("packages/cli/dist/index.js"),
          "check",
          "--offline",
          ".",
        ],
        [
          process.execPath,
          "--import",
          "clickbox-cli/register",
          "--input-type=module",
          "-e",
          `import assert from 'node:assert/strict';
        for (const [name,inputs] of ${JSON.stringify(cases.map(({ name, inputs }) => [name, inputs]))}) {
          const {default:q}=await import('./'+name+'.query.sql');
          assert.equal(q.joinUseNulls,true,name);
          assert.deepEqual(q.params,inputs,name);
          assert.equal(typeof q.stream,'function',name);
        }`,
        ],
      ] as const) {
        const result = yield* capture(file, args, cwd, env).pipe(
          Effect.timeout("12 seconds"),
        );
        expect(result.status, result.stdout + result.stderr).toBe(0);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
