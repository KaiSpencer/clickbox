import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rpcServer } from "./rpc.ts";
import { remoteSchema } from "./remote-schema.ts";
const uri = (file: string) => pathToFileURL(file).href;
type Point = { line: number; character: number };
type Range = { start: Point; end: Point };
type Item = { label: string; textEdit: { newText: string; range: Range } };

it.live(
  "clickbox lsp serves cursor-aware SQL against a changing offline project",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "clickbox-lsp-",
      });
      yield* fs.copy("e2e/migrations", join(root, "schema"));
      yield* fs.writeFileString(
        join(root, "tsconfig.base.json"),
        JSON.stringify({
          contentMappers: [
            { package: "clickbox-cli", options: { migrations: "schema" } },
          ],
        }),
      );
      yield* fs.writeFileString(
        join(root, "tsconfig.json"),
        JSON.stringify({ extends: "./tsconfig.base.json" }),
      );
      const {
        rpc,
        request,
        notify: send,
        exit,
      } = yield* rpcServer(["packages/cli/dist/index.js", "lsp"]);
      const reports = new Map<number, { message: string }[]>();
      rpc.onNotification(
        "textDocument/publishDiagnostics",
        ({ version, diagnostics }) => reports.set(version, diagnostics),
      );
      rpc.listen();
      const textDocument = { uri: uri(join(root, "test.sql")) };
      let version = 0;
      const edit = Effect.fn(function* (marked: string) {
        const character = marked.indexOf("|");
        const text = marked.replace("|", "");
        if (++version === 1)
          yield* send("textDocument/didOpen", {
            textDocument: { ...textDocument, languageId: "sql", version, text },
          });
        else
          yield* send("textDocument/didChange", {
            textDocument: { ...textDocument, version },
            contentChanges: [{ text }],
          });
        return { textDocument, position: { line: 0, character } };
      });
      const complete = Effect.fn(function* (sql: string) {
        return yield* request<Item[]>(
          "textDocument/completion",
          yield* edit(sql),
        );
      });
      const hover = Effect.fn(function* (sql: string) {
        return (yield* request<{ contents: { value: string } } | null>(
          "textDocument/hover",
          yield* edit(sql),
        ))?.contents.value;
      });
      const actions = Effect.fn(function* (marked: string) {
        const { position } = yield* edit(marked);
        return yield* request<
          {
            title: string;
            edit: {
              documentChanges: { edits: { range: Range; newText: string }[] }[];
            };
          }[]
        >("textDocument/codeAction", {
          textDocument,
          range: { start: position, end: position },
          context: { diagnostics: [] },
        });
      });
      const format = Effect.fn(function* (sql: string) {
        yield* edit(sql);
        return yield* request<{ newText: string }[]>(
          "textDocument/formatting",
          {
            textDocument,
            options: { tabSize: 2, insertSpaces: true },
          },
        );
      });
      yield* request("initialize", {
        processId: process.pid,
        rootUri: uri(root),
        capabilities: {},
      });
      yield* send("initialized", {});
      const columns = ["id", "workspace_id", "name"];
      for (const sql of [
        "SELECT | FROM events",
        "SELECT na| FROM events WHERE",
        "SELECT na| FROM events WHERE id =",
        "SELECT id FROM events WHERE wo| ORDER BY",
        "SELECT e.| FROM events AS e",
        "SELECT id FROM events WHERE id = {x:UInt64} AND wo|",
        "SELECT id FROM events ORDER BY id, na|",
        "SELECT " + " ".repeat(64) + "| FROM events",
      ]) {
        expect(
          (yield* complete(sql)).map((i) => i.label),
          sql,
        ).toEqual(columns);
      }
      for (const sql of [
        "SELECT id AS na| FROM events",
        "SELECT id FROM events WHERE id = 4|2",
        "SELECT id FROM events WHERE id = 42|",
        "SELECT bad.| FROM events e",
        "SELECT 'na|' FROM events",
        "SELECT id FROM events -- na|",
        "SELECT id FROM events JOIN other ON |",
      ])
        expect(yield* complete(sql), sql).toEqual([]);
      expect(
        (yield* complete("SELECT * FROM ev|")).map((i) => i.label),
      ).toEqual(["activity", "boundaries", "events", "spans", "usage_events"]);
      for (const sql of [
        "SELECT id FROM events WHERE workspace_id = {|",
        "SELECT e.id FROM events e WHERE e.workspace_id = {wo|}",
        "SELECT id FROM events WHERE workspace_id = {|} ORDER BY id",
      ]) {
        const items = yield* complete(sql);
        const edit = items[0]?.textEdit;
        expect(edit?.newText, sql).toBe("workspaceId:UInt64}");
        expect(edit?.range.start.character).toBe(sql.indexOf("{") + 1);
        expect(edit?.range.end.character).toBe(
          sql.includes("}") ? sql.indexOf("}") : sql.indexOf("|"),
        );
      }
      expect(
        yield* complete("SELECT id FROM events -- workspace_id = {|"),
      ).toEqual([]);
      expect(
        yield* complete("SELECT id FROM events WHERE missing = {|"),
      ).toEqual([]);
      expect(
        (yield* complete(
          "SELECT b.| FROM events e JOIN boundaries b ON e.id = b.id",
        )).map((i) => i.label),
      ).toEqual(["id", "bucket", "value"]);
      expect(
        (yield* complete(
          "SELECT | FROM events e JOIN boundaries b ON e.id = b.id",
        )).map((i) => i.label),
      ).not.toContain("id");
      expect(
        (yield* complete(
          "WITH s AS (SELECT name AS label, id FROM events) SELECT s.| FROM s",
        )).map((i) => i.label),
      ).toEqual(["label", "id"]);
      expect(
        (yield* complete("SELECT x.| FROM (SELECT id FROM events) AS x")).map(
          (i) => i.label,
        ),
      ).toEqual(["id"]);
      expect(
        (yield* complete(
          "WITH s AS (SELECT | FROM events) SELECT id FROM boundaries",
        )).map((i) => i.label),
      ).toEqual(columns);
      const shape = yield* hover(
        "SEL|ECT name, count() AS total FROM events GROUP BY name",
      );
      expect(shape).toContain("name: string");
      expect(shape).toContain("total: bigint");
      const hints = yield* request<{ label: string; position: Point }[]>(
        "textDocument/inlayHint",
        {
          textDocument,
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 50 },
          },
        },
      );
      expect(hints.map((h) => [h.label, h.position.character])).toEqual([
        [": string", 11],
        [": bigint", 29],
      ]);
      // Queries can return types that parameters cannot have.
      const wide = yield* hover(
        "SEL|ECT toUInt256(1) AS big, toIPv6('::1') AS ip, CAST('a', 'Enum8(\\'a\\' = 1)') AS kind",
      );
      expect(wide).toContain("big: bigint");
      expect(wide).toContain("ip: string");
      expect(wide).toContain("kind: string");
      expect(
        yield* hover(
          "SELECT {items|:Array(Nullable(UInt64))} AS xs FROM events",
        ),
      ).toContain("ReadonlyArray<bigint | null>");
      const nestedFix = (yield* actions(
        "SELECT id FROM events WHERE workspace_id = {key:Nullable(UInt|32)}",
      ))[0]?.edit.documentChanges[0]?.edits[0];
      expect(nestedFix?.newText).toBe("Nullable(UInt64)");
      expect(
        yield* actions(
          "SELECT id FROM events WHERE workspace_id = {key:Nullable(UInt|64)}",
        ),
      ).toEqual([]);
      expect(
        nestedFix!.range.end.character - nestedFix!.range.start.character,
      ).toBe("Nullable(UInt32)".length);
      const fix = (yield* actions(
        "SELECT id FROM events WHERE workspace_id = {key:UInt|32}",
      ))[0];
      expect(reports.get(version)?.[0]?.message).toContain(
        "workspace_id is UInt64",
      );
      expect(fix?.edit.documentChanges[0]?.edits[0]?.newText).toBe("UInt64");
      expect(
        (yield* actions("SELECT worksp|ce_id FROM events"))[0]?.edit
          .documentChanges[0]?.edits[0]?.newText,
      ).toBe("workspace_id");
      expect(
        (yield* actions("SELECT |* FROM events"))[0]?.edit.documentChanges[0]
          ?.edits[0]?.newText,
      ).toBe("id, workspace_id, name");
      expect(yield* actions("SELECT count(|*) AS total FROM events")).toEqual(
        [],
      );
      const aliased = "SELECT name AS id FROM events ORDER BY i|d";
      expect(yield* hover(aliased)).toContain("String");
      expect(
        yield* hover("SELECT name AS id FROM events e ORDER BY e.i|d"),
      ).toContain("UInt64");
      expect(
        (yield* complete("SELECT name AS label FROM events ORDER BY la|")).map(
          (i) => i.label,
        ),
      ).toContain("label");
      expect(
        (yield* complete(
          "SELECT name AS label FROM events e ORDER BY e.|",
        )).map((i) => i.label),
      ).not.toContain("label");
      const alias = yield* request<{ uri: string; range: Range }>(
        "textDocument/definition",
        yield* edit(aliased),
      );
      expect(alias.uri).toBe(textDocument.uri);
      expect(alias.range.start.character).toBe(15);
      yield* edit("-- query\nSHOW TABLES");
      yield* Effect.promise(() =>
        expect.poll(() => reports.get(version)).toEqual([]),
      );
      const replacement = yield* complete("/* 🐦 */ SELECT n|me FROM events");
      expect(replacement.find((i) => i.label === "name")?.textEdit).toEqual({
        newText: "name",
        range: {
          start: { line: 0, character: 16 },
          end: { line: 0, character: 19 },
        },
      });
      expect(yield* hover("SELECT id FROM ev|ents")).toContain("workspace_id");
      expect(
        yield* hover("SELECT id FROM events WHERE workspace_|id = {x:UInt64}"),
      ).toContain("sorting key");
      expect(
        yield* hover("SELECT id FROM events WHERE workspace_id = {x|:UInt64}"),
      ).toContain("bigint");
      const status = "SELECT id FROM events WHERE name = {x:Enum('a', 'b')}";
      expect(yield* hover(status.replace("{x", "{x|"))).toContain('"a" | "b"');
      expect(yield* actions(status.replace("Enum", "En|um"))).toEqual([]);
      yield* actions(
        "SELECT id FROM events WHERE workspace_id = {x:En|um('a', 'b')}",
      );
      expect(reports.get(version)?.[0]?.message).toContain(
        "workspace_id is UInt64",
      );
      for (const [sql, line] of [
        ["SELECT na|me FROM events", 3],
        ["SELECT id FROM ev|ents", 0],
      ] as const) {
        const location = yield* request<{ uri: string; range: Range }>(
          "textDocument/definition",
          yield* edit(sql),
        );
        expect(location.uri).toContain("001_table.sql");
        expect(location.range.start.line).toBe(line);
      }
      expect((yield* format("select name from events;\n"))[0]?.newText).toBe(
        "SELECT name\nFROM events;\n",
      );
      expect(yield* format("SELECT name FROM events -- keep")).toEqual([]);
      expect(yield* format("INSERT INTO events VALUES (1,2,'test')")).toEqual(
        [],
      );
      yield* edit("INSERT INTO events (id) SELECT {id:String}");
      yield* Effect.promise(() =>
        expect
          .poll(() => reports.get(version)?.[0]?.message)
          .toContain("events.id expects UInt64"),
      );
      yield* edit("INSERT INTO events (id) SELECT {id:UInt64}");
      yield* Effect.promise(() =>
        expect.poll(() => reports.get(version)).toEqual([]),
      );
      yield* edit("SELECT missing FROM events");
      yield* Effect.promise(() =>
        expect
          .poll(() => reports.get(version)?.[0]?.message)
          .toContain("UNKNOWN_IDENTIFIER missing"),
      );
      const sorted =
        "WITH {sort:Enum('id', 'name')} AS s SELECT id FROM events ORDER BY if(s = 'name', NAME, '')";
      yield* edit(sorted.replace("NAME", "nme"));
      yield* Effect.promise(() =>
        expect
          .poll(() => reports.get(version)?.[0]?.message)
          .toContain('UNKNOWN_IDENTIFIER nme when sort is "name"'),
      );
      yield* edit(sorted.replace("s = 'name'", "s = 'nme'"));
      yield* Effect.promise(() =>
        expect
          .poll(() => reports.get(version)?.[0]?.message)
          .toContain('Enum parameter sort has no name "nme"'),
      );
      yield* edit(sorted.replace("NAME", "name"));
      yield* Effect.promise(() =>
        expect.poll(() => reports.get(version)).toEqual([]),
      );
      yield* edit("SELECT e.name FROM events AS e");
      yield* Effect.promise(() =>
        expect.poll(() => reports.get(version)).toEqual([]),
      );
      const ddl = join(
        root,
        "schema/20261218090000_create_events/001_table.sql",
      );
      yield* fs.writeFileString(
        ddl,
        (yield* fs.readFileString(ddl)).replace(
          "name String",
          "name String, label String",
        ),
      );
      yield* send("workspace/didChangeWatchedFiles", {
        changes: [{ uri: uri(ddl), type: 2 }],
      });
      expect(
        (yield* complete("SELECT | FROM events")).map((i) => i.label),
      ).toContain("label");
      const config = join(root, "tsconfig.json");
      yield* fs.writeFileString(
        config,
        JSON.stringify({
          contentMappers: [
            {
              package: "clickbox-cli",
              options: { migrations: "db/migrations", source: "desired" },
            },
          ],
        }),
      );
      const notify = (file: string, type: number) =>
        send("workspace/didChangeWatchedFiles", {
          changes: [{ uri: uri(file), type }],
        });
      yield* notify(config, 2);
      expect(yield* hover("SELECT i|d FROM events")).toBeUndefined();
      const definition = join(root, "db/schema/sub/table.sql");
      yield* fs.makeDirectory(join(root, "db/schema/sub"), { recursive: true });
      for (const [i, type] of ["UInt32", "UInt64"].entries()) {
        yield* fs.writeFileString(
          definition,
          "CREATE TABLE events (id " + type + ") ENGINE=Memory",
        );
        yield* notify(definition, i + 1);
        expect(yield* hover("SELECT i|d FROM events")).toContain(type);
      }
      yield* fs.remove(definition);
      yield* notify(definition, 3);
      expect(yield* hover("SELECT i|d FROM events")).toBeUndefined();
      yield* send("textDocument/didClose", { textDocument });
      yield* request("shutdown");
      yield* send("exit");
      expect(yield* exit).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

// Hold a real HTTP request open instead of assuming how long a remote query takes.
it.live("cached completion bypasses an in-flight remote DESCRIBE", () =>
  Effect.gen(function* () {
    const { url, started, release, reads } = yield* remoteSchema;
    const {
      rpc,
      request,
      notify: send,
      exit,
    } = yield* rpcServer(["packages/cli/dist/index.js", "lsp"], {
      CLICKBOX_URL: url,
    });
    rpc.listen();
    const rootUri = uri(join(process.cwd(), "e2e"));
    const textDocument = { uri: rootUri + "/queries/test.sql" };
    const completion = () =>
      request<Item[]>("textDocument/completion", {
        textDocument,
        position: { line: 0, character: 8 },
      });
    yield* request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {},
    });
    yield* send("initialized", {});
    yield* send("textDocument/didOpen", {
      textDocument: {
        ...textDocument,
        version: 1,
        text: "SELECT id FROM events WHERE",
        languageId: "sql",
      },
    });
    expect((yield* completion()).map((item) => item.label)).toEqual(["id"]);
    yield* send("textDocument/didChange", {
      textDocument: { ...textDocument, version: 2 },
      contentChanges: [{ text: "SELECT id FROM events" }],
    });
    yield* started;
    expect((yield* completion()).map((item) => item.label)).toEqual(["id"]);
    expect(reads()).toBe(1);
    release.resolve();
    yield* request("shutdown");
    yield* send("exit");
    expect(yield* exit).toBe(0);
  }),
);
