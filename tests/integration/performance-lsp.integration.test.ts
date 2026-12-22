import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { remoteSchema } from "./remote-schema.ts";
import { rpcServer } from "./rpc.ts";

type Note = {
  code?: string;
  severity: number;
  message: string;
  range: { start: { character: number }; end: { character: number } };
};

const editor = Effect.fn(function* (
  root: string,
  options: { performanceHints?: boolean } = {},
  env: NodeJS.ProcessEnv = {},
) {
  const { rpc, request, notify, exit } = yield* rpcServer(
    ["packages/cli/dist/index.js", "lsp"],
    env,
  );
  // Every publication, so a test can see what arrived first.
  const published: { uri: string; version: number; diagnostics: Note[] }[] = [];
  rpc.onNotification("textDocument/publishDiagnostics", (p) =>
    published.push(p),
  );
  rpc.listen();
  const textDocument = {
    uri: pathToFileURL(join(root, "queries/test.sql")).href,
  };
  yield* request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(root).href,
    capabilities: {},
    initializationOptions: options,
  });
  yield* notify("initialized", {});
  let version = 0;
  return {
    request,
    notify,
    textDocument,
    published,
    edit: (text: string) =>
      ++version === 1
        ? notify("textDocument/didOpen", {
            textDocument: { ...textDocument, languageId: "sql", version, text },
          })
        : notify("textDocument/didChange", {
            textDocument: { ...textDocument, version },
            contentChanges: [{ text }],
          }),
    reports: () =>
      published.filter((p) => p.version === version).map((p) => p.diagnostics),
    stop: Effect.gen(function* () {
      yield* request("shutdown");
      yield* notify("exit");
      expect(yield* exit).toBe(0);
    }),
  };
});
const until = <T>(read: () => T, check: (value: T) => boolean) =>
  Effect.promise(() =>
    expect.poll(() => check(read()), { timeout: 10_000 }).toBe(true),
  );
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-perf-" });
  yield* fs.makeDirectory(join(root, "schema"));
  yield* fs.makeDirectory(join(root, "queries"));
  yield* fs.writeFileString(
    join(root, "tsconfig.json"),
    JSON.stringify({
      contentMappers: [
        { package: "clickbox-cli", options: { source: "desired" } },
      ],
    }),
  );
  const table = join(root, "schema/logs.sql");
  const define = (key: string) =>
    fs.writeFileString(
      table,
      "CREATE TABLE logs (workspace_id UInt64, name String, amount Float64) ENGINE = MergeTree ORDER BY " +
        key,
    );
  yield* define("(workspace_id, name)");
  return { root, table, define };
});
const slow = "SELECT name FROM logs WHERE amount = {amount:Float64}";

it.live("the editor notes a filter that misses the sorting key", () =>
  Effect.gen(function* () {
    const { root, table, define } = yield* project;
    const lsp = yield* editor(root);
    yield* lsp.edit(slow);
    yield* until(lsp.reports, (r) => r.length === 2);
    // Ordinary diagnostics do not wait for the note.
    const [first, second] = lsp.reports();
    expect(first).toEqual([]);
    expect(second).toMatchObject([
      {
        code: "sorting-key",
        severity: 3,
        message:
          "This filter doesn't use the sorting key of logs (workspace_id, name).",
        range: {
          start: { character: slow.indexOf("amount") },
          end: { character: slow.indexOf("amount") + 6 },
        },
      },
    ]);
    const position = { line: 0, character: slow.indexOf("amount") };
    const actions = yield* lsp.request<
      { title: string; edit: { documentChanges: { edits: object[] }[] } }[]
    >("textDocument/codeAction", {
      textDocument: lsp.textDocument,
      range: { start: position, end: position },
      context: { diagnostics: [] },
    });
    expect(actions[0]?.edit.documentChanges[0]?.edits).toMatchObject([
      { newText: "-- clickbox-ignore sorting-key\n" },
    ]);

    // Changing the key replaces the probe.
    yield* define("(amount, workspace_id)");
    yield* lsp.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: pathToFileURL(table).href, type: 2 }],
    });
    const byName = "SELECT amount FROM logs WHERE lower(name) = 'x'";
    yield* lsp.edit(byName);
    yield* until(lsp.reports, (r) => r.at(-1)?.length === 1);
    expect(lsp.reports().at(-1)?.[0]?.message).toContain(
      "(amount, workspace_id)",
    );

    const hover = yield* lsp.request<{ contents: { value: string } }>(
      "textDocument/hover",
      {
        textDocument: lsp.textDocument,
        position: { line: 0, character: byName.indexOf("logs") + 1 },
      },
    );
    expect(hover.contents.value).toContain("Sorting key: amount, workspace_id");
    const tables = yield* lsp.request<{ label: string }[]>(
      "textDocument/completion",
      {
        textDocument: lsp.textDocument,
        position: { line: 0, character: byName.indexOf("logs") + 1 },
      },
    );
    expect(tables.map((t) => t.label)).toEqual(["logs"]);

    // An ignored file, a filter on the key and an invalid query, each followed
    // by a noted one to prove that the probe was still running.
    for (const quiet of [
      "-- clickbox-ignore sorting-key: small table\n" + byName,
      "SELECT name FROM logs WHERE amount = 1",
      "SELECT missing FROM logs WHERE name = 'x'",
    ]) {
      yield* lsp.edit(quiet);
      yield* until(lsp.reports, (r) => r.length > 0);
      yield* Effect.sleep("300 millis");
      expect(
        lsp
          .reports()
          .flat()
          .filter((d) => d.code === "sorting-key"),
        quiet,
      ).toEqual([]);
      yield* lsp.edit(byName);
      yield* until(lsp.reports, (r) => r.at(-1)?.length === 1);
    }
    yield* lsp.stop;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("no notes when turned off or with a live schema", () =>
  Effect.gen(function* () {
    const { root } = yield* project;
    const remote = yield* remoteSchema;
    const off = yield* editor(root, { performanceHints: false });
    const live = yield* editor(
      join(process.cwd(), "e2e"),
      {},
      { CLICKBOX_URL: remote.url },
    );
    yield* off.edit(slow);
    // The same filter gets a note when the schema is replayed.
    yield* live.edit("SELECT id FROM events WHERE id % 2 = {n:UInt64}");
    yield* remote.started;
    remote.release.resolve();
    yield* until(off.reports, (r) => r.length > 0);
    yield* until(live.reports, (r) => r.length > 0);
    const hover = yield* live.request<{ contents: { value: string } }>(
      "textDocument/hover",
      {
        textDocument: live.textDocument,
        position: { line: 0, character: "SELECT id FROM ev".length },
      },
    );
    expect(hover.contents.value).toContain("sorting key");
    yield* Effect.sleep("1 second");
    expect(off.reports()).toEqual([[]]);
    expect(live.reports()).toEqual([[]]);
    // Neither notes nor hover asked for more than analysis needs.
    expect(remote.unexpected()).toBe(0);
    yield* off.stop;
    yield* live.stop;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("notes queries opened together in two projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({
      prefix: "clickbox-perf-",
    });
    const uris: string[] = [];
    for (const name of ["a", "b"]) {
      yield* fs.makeDirectory(join(root, name, "schema"), { recursive: true });
      yield* fs.writeFileString(
        join(root, name, "tsconfig.json"),
        JSON.stringify({
          contentMappers: [
            { package: "clickbox-cli", options: { source: "desired" } },
          ],
        }),
      );
      yield* fs.writeFileString(
        join(root, name, "schema/logs.sql"),
        `CREATE TABLE logs (key_${name} UInt64, amount UInt64) ENGINE = MergeTree ORDER BY key_${name}`,
      );
      uris.push(pathToFileURL(join(root, name, "query.sql")).href);
    }
    const lsp = yield* editor(root);
    for (const uri of uris)
      yield* lsp.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: "sql",
          version: 1,
          text: "SELECT amount FROM logs WHERE amount = 1",
        },
      });
    const messages = () =>
      uris.map((uri) =>
        lsp.published
          .filter((p) => p.uri === uri)
          .flatMap((p) => p.diagnostics.map((d) => d.message)),
      );
    yield* until(messages, (m) => m.every((found) => found.length === 1));
    expect(messages()[0]![0]).toContain("(key_a)");
    expect(messages()[1]![0]).toContain("(key_b)");
    yield* lsp.stop;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a slow and failing schema read delays nothing else", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { root } = yield* project;
    const log = join(root, "reads.txt"),
      preload = join(root, "slow.cjs");
    // Blocks as embedded ClickHouse does, and then fails.
    yield* fs.writeFileString(
      preload,
      `const { appendFileSync } = require("node:fs");
const { Session } = require(${JSON.stringify(createRequire(join(process.cwd(), "packages/core/package.json")).resolve("chdb"))});
for (const name of Object.getOwnPropertyNames(Session.prototype).filter((n) => n.startsWith("query"))) {
  const original = Session.prototype[name];
  Session.prototype[name] = function (sql, ...rest) {
    if (!String(sql).includes("system.projections")) return original.call(this, sql, ...rest);
    appendFileSync(${JSON.stringify(log)}, Date.now() + "\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    throw Error("no details");
  };
}`,
    );
    const lsp = yield* editor(
      root,
      {},
      { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
    );
    const warned = "SELECT name FROM logs WHERE workspace_id = {id:UInt32}";
    yield* lsp.edit(warned);
    yield* until(lsp.reports, (r) => r.length === 1);
    const arrived = Date.now();
    expect(lsp.reports()[0]).toHaveLength(1);
    const reads = fs
      .readFileString(log)
      .pipe(Effect.map((text) => text.trim().split("\n").map(Number)));
    yield* Effect.sleep("300 millis");
    const [started] = yield* reads;
    expect(arrived - started!).toBeLessThan(1000);
    // The next edit does not try again.
    yield* lsp.edit(warned + " ");
    yield* until(lsp.reports, (r) => r.length === 1);
    yield* Effect.sleep("300 millis");
    // Nor does a hover, which would show the key.
    const hover = yield* lsp.request<{ contents: { value: string } }>(
      "textDocument/hover",
      {
        textDocument: lsp.textDocument,
        position: { line: 0, character: warned.indexOf("logs") + 1 },
      },
    );
    expect(hover.contents.value).toContain("logs");
    expect(yield* reads).toHaveLength(1);
    yield* lsp.stop;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
