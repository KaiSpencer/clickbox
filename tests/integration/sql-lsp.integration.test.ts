import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMessageConnection } from "vscode-jsonrpc/node.js";
import { test, expect } from "vitest";

const uri = (file: string) => pathToFileURL(file).href;
type Point = { line: number; character: number };
type Range = { start: Point; end: Point };
type Item = { label: string; textEdit: { newText: string; range: Range } };

test("clickbox lsp serves cursor-aware SQL against a changing offline project", async () => {
  const root = mkdtempSync(join(tmpdir(), "clickbox-lsp-"));
  cpSync("e2e/migrations", join(root, "schema"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.base.json"),
    JSON.stringify({
      contentMappers: [
        { package: "clickbox-cli", options: { migrations: "schema" } },
      ],
    }),
  );
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./tsconfig.base.json" }),
  );
  const child = spawn(process.execPath, ["packages/cli/dist/index.js", "lsp"], {
    stdio: "pipe",
  });
  const exit = once(child, "exit");
  const rpc = createMessageConnection(child.stdout, child.stdin);
  const reports = new Map<number, { message: string }[]>();
  rpc.onNotification(
    "textDocument/publishDiagnostics",
    ({ version, diagnostics }) => reports.set(version, diagnostics),
  );
  rpc.listen();
  const textDocument = { uri: uri(join(root, "test.sql")) };
  let version = 0;
  async function edit(marked: string) {
    const character = marked.indexOf("|");
    const text = marked.replace("|", "");
    if (++version === 1)
      await rpc.sendNotification("textDocument/didOpen", {
        textDocument: { ...textDocument, languageId: "sql", version, text },
      });
    else
      await rpc.sendNotification("textDocument/didChange", {
        textDocument: { ...textDocument, version },
        contentChanges: [{ text }],
      });
    return { textDocument, position: { line: 0, character } };
  }
  const complete = async (sql: string) =>
    rpc.sendRequest<Item[]>("textDocument/completion", await edit(sql));
  const hover = async (sql: string) =>
    (
      await rpc.sendRequest<{ contents: { value: string } }>(
        "textDocument/hover",
        await edit(sql),
      )
    )?.contents.value;
  const actions = async (marked: string) => {
    const { position } = await edit(marked);
    return rpc.sendRequest<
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
  };
  const format = async (sql: string) => {
    await edit(sql);
    return rpc.sendRequest<{ newText: string }[]>("textDocument/formatting", {
      textDocument,
      options: { tabSize: 2, insertSpaces: true },
    });
  };
  try {
    await rpc.sendRequest("initialize", {
      processId: process.pid,
      rootUri: uri(root),
      capabilities: {},
    });
    await rpc.sendNotification("initialized", {});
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
        (await complete(sql)).map((i) => i.label),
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
      expect(await complete(sql), sql).toEqual([]);
    expect((await complete("SELECT * FROM ev|")).map((i) => i.label)).toEqual([
      "activity",
      "boundaries",
      "events",
      "spans",
      "usage_events",
    ]);
    for (const sql of [
      "SELECT id FROM events WHERE workspace_id = {|",
      "SELECT e.id FROM events e WHERE e.workspace_id = {wo|}",
      "SELECT id FROM events WHERE workspace_id = {|} ORDER BY id",
    ]) {
      const items = await complete(sql);
      const edit = items[0]?.textEdit;
      expect(edit?.newText, sql).toBe("workspaceId:UInt64}");
      expect(edit?.range.start.character).toBe(sql.indexOf("{") + 1);
      expect(edit?.range.end.character).toBe(
        sql.includes("}") ? sql.indexOf("}") : sql.indexOf("|"),
      );
    }
    expect(
      await complete("SELECT id FROM events -- workspace_id = {|"),
    ).toEqual([]);
    expect(await complete("SELECT id FROM events WHERE missing = {|")).toEqual(
      [],
    );
    expect(
      (
        await complete(
          "SELECT b.| FROM events e JOIN boundaries b ON e.id = b.id",
        )
      ).map((i) => i.label),
    ).toEqual(["id", "bucket", "value"]);
    expect(
      (
        await complete(
          "SELECT | FROM events e JOIN boundaries b ON e.id = b.id",
        )
      ).map((i) => i.label),
    ).not.toContain("id");
    expect(
      (
        await complete(
          "WITH s AS (SELECT name AS label, id FROM events) SELECT s.| FROM s",
        )
      ).map((i) => i.label),
    ).toEqual(["label", "id"]);
    expect(
      (await complete("SELECT x.| FROM (SELECT id FROM events) AS x")).map(
        (i) => i.label,
      ),
    ).toEqual(["id"]);
    expect(
      (
        await complete(
          "WITH s AS (SELECT | FROM events) SELECT id FROM boundaries",
        )
      ).map((i) => i.label),
    ).toEqual(columns);
    const shape = await hover(
      "SEL|ECT name, count() AS total FROM events GROUP BY name",
    );
    expect(shape).toContain("name: string");
    expect(shape).toContain("total: bigint");
    const hints = await rpc.sendRequest<{ label: string; position: Point }[]>(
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
    expect(
      await hover("SELECT {items|:Array(Nullable(UInt64))} AS xs FROM events"),
    ).toContain("ReadonlyArray<bigint | null>");
    const nestedFix = (
      await actions(
        "SELECT id FROM events WHERE workspace_id = {key:Nullable(UInt|32)}",
      )
    )[0]?.edit.documentChanges[0]?.edits[0];
    expect(nestedFix?.newText).toBe("Nullable(UInt64)");
    expect(
      await actions(
        "SELECT id FROM events WHERE workspace_id = {key:Nullable(UInt|64)}",
      ),
    ).toEqual([]);
    expect(
      nestedFix!.range.end.character - nestedFix!.range.start.character,
    ).toBe("Nullable(UInt32)".length);
    const fix = (
      await actions("SELECT id FROM events WHERE workspace_id = {key:UInt|32}")
    )[0];
    expect(reports.get(version)?.[0]?.message).toContain(
      "workspace_id is UInt64",
    );
    expect(fix?.edit.documentChanges[0]?.edits[0]?.newText).toBe("UInt64");
    expect(
      (await actions("SELECT worksp|ce_id FROM events"))[0]?.edit
        .documentChanges[0]?.edits[0]?.newText,
    ).toBe("workspace_id");
    expect(
      (await actions("SELECT |* FROM events"))[0]?.edit.documentChanges[0]
        ?.edits[0]?.newText,
    ).toBe("id, workspace_id, name");
    expect(await actions("SELECT count(|*) AS total FROM events")).toEqual([]);
    const aliased = "SELECT name AS id FROM events ORDER BY i|d";
    expect(await hover(aliased)).toContain("String");
    expect(
      await hover("SELECT name AS id FROM events e ORDER BY e.i|d"),
    ).toContain("UInt64");
    expect(
      (await complete("SELECT name AS label FROM events ORDER BY la|")).map(
        (i) => i.label,
      ),
    ).toContain("label");
    expect(
      (await complete("SELECT name AS label FROM events e ORDER BY e.|")).map(
        (i) => i.label,
      ),
    ).not.toContain("label");
    const alias = await rpc.sendRequest<{ uri: string; range: Range }>(
      "textDocument/definition",
      await edit(aliased),
    );
    expect(alias.uri).toBe(textDocument.uri);
    expect(alias.range.start.character).toBe(15);
    await edit("-- query\nSHOW TABLES");
    await expect.poll(() => reports.get(version)).toEqual([]);
    const replacement = await complete("/* 🐦 */ SELECT n|me FROM events");
    expect(replacement.find((i) => i.label === "name")?.textEdit).toEqual({
      newText: "name",
      range: {
        start: { line: 0, character: 16 },
        end: { line: 0, character: 19 },
      },
    });
    expect(await hover("SELECT id FROM ev|ents")).toContain("workspace_id");
    expect(
      await hover("SELECT id FROM events WHERE workspace_|id = {x:UInt64}"),
    ).toContain("sorting key");
    expect(
      await hover("SELECT id FROM events WHERE workspace_id = {x|:UInt64}"),
    ).toContain("bigint");
    for (const [sql, line] of [
      ["SELECT na|me FROM events", 3],
      ["SELECT id FROM ev|ents", 0],
    ] as const) {
      const location = await rpc.sendRequest<{ uri: string; range: Range }>(
        "textDocument/definition",
        await edit(sql),
      );
      expect(location.uri).toContain("001_table.sql");
      expect(location.range.start.line).toBe(line);
    }
    expect((await format("select name from events;\n"))[0]?.newText).toBe(
      "SELECT name\nFROM events;\n",
    );
    expect(await format("SELECT name FROM events -- keep")).toEqual([]);
    expect(await format("INSERT INTO events VALUES (1,2,'test')")).toEqual([]);
    await edit("INSERT INTO events (id) SELECT {id:String}");
    await expect
      .poll(() => reports.get(version)?.[0]?.message)
      .toContain("events.id expects UInt64");
    await edit("INSERT INTO events (id) SELECT {id:UInt64}");
    await expect.poll(() => reports.get(version)).toEqual([]);
    await edit("SELECT missing FROM events");
    await expect
      .poll(() => reports.get(version)?.[0]?.message)
      .toContain("UNKNOWN_IDENTIFIER");
    await edit("SELECT e.name FROM events AS e");
    await expect.poll(() => reports.get(version)).toEqual([]);
    const ddl = join(root, "schema/20261218090000_create_events/001_table.sql");
    writeFileSync(
      ddl,
      readFileSync(ddl, "utf8").replace(
        "name String",
        "name String, label String",
      ),
    );
    await rpc.sendNotification("workspace/didChangeWatchedFiles", {
      changes: [{ uri: uri(ddl), type: 2 }],
    });
    expect(
      (await complete("SELECT | FROM events")).map((i) => i.label),
    ).toContain("label");
    const config = join(root, "tsconfig.json");
    writeFileSync(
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
      rpc.sendNotification("workspace/didChangeWatchedFiles", {
        changes: [{ uri: uri(file), type }],
      });
    await notify(config, 2);
    expect(await hover("SELECT i|d FROM events")).toBeUndefined();
    const definition = join(root, "db/schema/sub/table.sql");
    mkdirSync(join(root, "db/schema/sub"), { recursive: true });
    for (const [i, type] of ["UInt32", "UInt64"].entries()) {
      writeFileSync(
        definition,
        "CREATE TABLE events (id " + type + ") ENGINE=Memory",
      );
      await notify(definition, i + 1);
      expect(await hover("SELECT i|d FROM events")).toContain(type);
    }
    rmSync(definition);
    await notify(definition, 3);
    expect(await hover("SELECT i|d FROM events")).toBeUndefined();
    await rpc.sendNotification("textDocument/didClose", { textDocument });
    await rpc.sendRequest("shutdown");
    await rpc.sendNotification("exit");
    expect((await exit)[0]).toBe(0);
  } finally {
    rpc.dispose();
    if (child.exitCode === null) child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

// Hold a real HTTP request open instead of assuming how long a remote query takes.
test("cached completion bypasses an in-flight remote DESCRIBE", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const http = createServer(async (req, res) => {
    const query = await text(req);
    if (query.includes("system.functions")) {
      res.end();
      return;
    }
    if (query.includes("system.columns")) {
      reads++;
      res.end(
        '{"table":"events","name":"id","type":"UInt64","is_in_sorting_key":1}\n',
      );
    } else if (query.includes("DESCRIBE TABLE")) {
      started.resolve();
      await release.promise;
      res.end('{"name":"id","type":"UInt64"}\n');
    } else res.writeHead(400).end();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string")
    throw Error("Expected TCP address");
  const child = spawn(process.execPath, ["packages/cli/dist/index.js", "lsp"], {
    env: { ...process.env, CLICKBOX_URL: "http://127.0.0.1:" + address.port },
  });
  const rpc = createMessageConnection(child.stdout, child.stdin);
  const exit = once(child, "exit");
  rpc.listen();
  const rootUri = uri(join(process.cwd(), "e2e"));
  const textDocument = { uri: rootUri + "/queries/test.sql" };
  const completion = () =>
    rpc.sendRequest<Item[]>("textDocument/completion", {
      textDocument,
      position: { line: 0, character: 8 },
    });
  try {
    await rpc.sendRequest("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {},
    });
    await rpc.sendNotification("initialized", {});
    await rpc.sendNotification("textDocument/didOpen", {
      textDocument: {
        ...textDocument,
        version: 1,
        text: "SELECT id FROM events WHERE",
        languageId: "sql",
      },
    });
    expect((await completion()).map((item) => item.label)).toEqual(["id"]);
    await rpc.sendNotification("textDocument/didChange", {
      textDocument: { ...textDocument, version: 2 },
      contentChanges: [{ text: "SELECT id FROM events" }],
    });
    await started.promise;
    expect((await completion()).map((item) => item.label)).toEqual(["id"]);
    expect(reads).toBe(1);
    release.resolve();
    await rpc.sendRequest("shutdown");
    await rpc.sendNotification("exit");
    expect((await exit)[0]).toBe(0);
  } finally {
    release.resolve();
    rpc.dispose();
    if (child.exitCode === null) child.kill();
    http.close();
    http.closeAllConnections();
  }
});
