import {
  readdirSync,
  existsSync,
  statSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMessageConnection } from "vscode-jsonrpc/node.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer, expect } from "@effect/vitest";
import { Context, Effect, FileSystem, Schedule, Layer } from "effect";
import { check, root } from "../../e2e/fixtures.ts";

const uri = (path: string) => pathToFileURL(path).href;
type Diagnostics = { items: { code: number; message: string }[] };

class LanguageServer extends Context.Service<
  LanguageServer,
  ReturnType<typeof createMessageConnection>
>()("tests/LanguageServer") {}
let markerRoot: string;
const server = Layer.effect(LanguageServer)(
  Effect.gen(function* () {
    const connection = yield* Effect.acquireRelease(
      Effect.sync(() => {
        markerRoot = mkdtempSync(join(tmpdir(), "clickbox-host-"));
        const child = spawn(check[0], ["--lsp", "--stdio"], {
          cwd: join(root, ".."),
          stdio: "pipe",
          env: {
            ...process.env,
            TMPDIR: markerRoot,
            TEMP: markerRoot,
            TMP: markerRoot,
          },
        });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (text: string) => {
          stderr += text;
        });
        const rpc = createMessageConnection(child.stdout, child.stdin);
        rpc.onRequest(
          "workspace/configuration",
          ({ items }: { items: unknown[] }) =>
            items.map(() => ({ contentMappers: { enabled: true } })),
        );
        rpc.listen();
        return {
          child,
          rpc,
          exited: once(child, "close"),
          stderr: () => stderr.trim(),
        };
      }),
      ({ child, rpc }) =>
        Effect.sync(() => {
          rpc.dispose();
          child.kill();
          rmSync(markerRoot, { recursive: true, force: true });
        }),
    );
    const { rpc } = connection;
    yield* Effect.tryPromise(() =>
      rpc.sendRequest("initialize", {
        initializationOptions: {
          runExternalCode: true,
          contentMappers: true,
        },
        processId: process.pid,
        rootUri: uri(join(root, "..")),
        capabilities: { textDocument: { diagnostic: {} } },
        workspaceFolders: [{ uri: uri(join(root, "..")), name: "fixture" }],
      }),
    );
    yield* Effect.tryPromise(() => rpc.sendNotification("initialized", {}));
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Effect.tryPromise(() => rpc.sendRequest("shutdown"));
        yield* Effect.tryPromise(() => rpc.sendNotification("exit"));
        const [status] = yield* Effect.tryPromise(() => connection.exited);
        // TypeScript 7.1.2 can report cancellation after acknowledging shutdown.
        const stderr = connection.stderr();
        if (status !== 1 || stderr !== "context canceled")
          expect(status, stderr).toBe(0);
      }).pipe(Effect.timeout("3 seconds"), Effect.orDie),
    );
    return rpc;
  }),
);

layer(Layer.merge(NodeServices.layer, server), { excludeTestServices: true })(
  "TypeScript language server",
  (it) => {
    it.effect(
      "maps query fields and parameters between SQL and TypeScript",
      () =>
        Effect.gen(function* () {
          const rpc = yield* LanguageServer;
          const fs = yield* FileSystem.FileSystem;
          const project = yield* fs.makeTempDirectoryScoped({
            directory: root,
            prefix: ".editor-",
          });
          for (const entry of ["queries", "migrations"])
            yield* fs.copy(join(root, entry), join(project, entry));
          const config = yield* fs.readFileString(join(root, "tsconfig.json"));
          yield* fs.writeFileString(
            join(project, "tsconfig.json"),
            config.replace("../tsconfig.json", "../../tsconfig.json"),
          );
          const sql =
            "/* π */ WITH filtered AS (SELECT * FROM events WHERE workspace_id = {workspaceId:UInt64}) SELECT upper(name) AS label, id FROM filtered";
          const textDocument = {
            uri: uri(join(project, "queries/get_events.sql")),
          };
          const consumer = { uri: uri(join(project, "promise.ts")) };
          const source =
            'import query from "./queries/get_events.sql"; declare const client: Parameters<typeof query.run>[0]; const rows = await query.run(client, { workspaceId: 42n }); rows[0]!.label; rows[0]!.id;';
          yield* fs.writeFileString(join(project, "promise.ts"), source);
          yield* fs.writeFileString(
            join(project, "queries/get_events.sql"),
            sql,
          );
          for (const [document, languageId, text] of [
            [textDocument, "sql", sql],
            [consumer, "typescript", source],
          ] as const) {
            yield* Effect.tryPromise(() =>
              rpc.sendNotification("textDocument/didOpen", {
                textDocument: { ...document, languageId, version: 1, text },
              }),
            );
            yield* Effect.addFinalizer(() =>
              Effect.promise(() =>
                rpc.sendNotification("textDocument/didClose", {
                  textDocument: document,
                }),
              ),
            );
          }
          const diagnostics = Effect.tryPromise(() =>
            rpc.sendRequest<Diagnostics>("textDocument/diagnostic", {
              textDocument,
            }),
          );
          expect((yield* diagnostics).items).toEqual([]);
          expect(
            (yield* Effect.tryPromise(() =>
              rpc.sendRequest<Diagnostics>("textDocument/diagnostic", {
                textDocument: consumer,
              }),
            )).items,
          ).toEqual([]);
          type Location = {
            uri: string;
            range: { start: { character: number }; end: { character: number } };
          };
          for (const [word, description] of [
            ["label", "String"],
            ["id", "UInt64"],
            ["workspaceId", "UInt64"],
          ] as const) {
            const character = sql.lastIndexOf(word);
            const result = yield* Effect.tryPromise(() =>
              rpc.sendRequest<{
                contents: { value: string };
                range: {
                  start: { character: number };
                  end: { character: number };
                };
              }>("textDocument/hover", {
                textDocument,
                position: { line: 0, character: character + 1 },
              }),
            );
            expect(result.contents.value).toContain(description);
            expect(result.range.start.character).toBe(character);
            expect(result.range.end.character).toBe(character + word.length);
            const use = source.indexOf(word);
            const definitions = yield* Effect.tryPromise(() =>
              rpc.sendRequest<Location[]>("textDocument/definition", {
                textDocument: consumer,
                position: { line: 0, character: use + 1 },
              }),
            );
            expect(definitions).toContainEqual(
              expect.objectContaining({
                uri: textDocument.uri,
                range: result.range,
              }),
            );
            const references = yield* Effect.tryPromise(() =>
              rpc.sendRequest<Location[]>("textDocument/references", {
                textDocument,
                position: { line: 0, character: character + 1 },
                context: { includeDeclaration: false },
              }),
            );
            expect(
              references.some(
                (ref) =>
                  ref.uri === consumer.uri && ref.range.start.character === use,
              ),
            ).toBe(true);
          }
          const edit = (version: number, text: string) =>
            Effect.tryPromise(() =>
              rpc.sendNotification("textDocument/didChange", {
                textDocument: { ...textDocument, version },
                contentChanges: [{ text }],
              }),
            );
          yield* edit(2, sql.replace("AS label", "AS title"));
          const changed = yield* Effect.tryPromise(() =>
            rpc.sendRequest<Diagnostics>("textDocument/diagnostic", {
              textDocument: consumer,
            }),
          );
          expect(
            changed.items.some((item) => item.message.includes("label")),
          ).toBe(true);
          yield* edit(3, "SELECT na FROM events");
          expect((yield* diagnostics).items.map((item) => item.code)).toEqual([
            1,
          ]);
        }),
    );
    it.effect(
      "refreshes desired imports for new, edited and removed definitions",
      () =>
        Effect.gen(function* () {
          const rpc = yield* LanguageServer;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* fs.makeTempDirectoryScoped({
            directory: root,
            prefix: ".desired-",
          });
          const file = join(cwd, "schema/table.sql"),
            query = join(cwd, "query.sql");
          yield* fs.makeDirectory(join(cwd, "schema"));
          yield* fs.writeFileString(
            join(cwd, "tsconfig.json"),
            JSON.stringify({
              extends: "../../tsconfig.json",
              contentMappers: [
                {
                  package: "clickbox-cli",
                  extensions: [".sql"],
                  options: { source: "desired" },
                },
              ],
              include: ["*.ts", "query.sql"],
            }),
          );
          yield* fs.writeFileString(query, "SELECT id FROM events");
          const consumer = join(cwd, "consumer.ts");
          const text =
            'import type {Row} from "./query.sql"; export const test:Row={id:1};';
          yield* fs.writeFileString(consumer, text);
          const textDocument = { uri: uri(consumer) };
          const markers = () =>
            readdirSync(markerRoot)
              .filter((d) => d.startsWith("clickbox-watch-"))
              .map((d) => join(markerRoot, d, "membership"))
              .filter((f) => existsSync(f));
          const old = new Set(markers());
          yield* Effect.tryPromise(() =>
            rpc.sendNotification("textDocument/didOpen", {
              textDocument: {
                ...textDocument,
                version: 1,
                languageId: "typescript",
                text,
              },
            }),
          );
          const diagnostics = (path: string) =>
            Effect.tryPromise(() =>
              rpc.sendRequest<Diagnostics>("textDocument/diagnostic", {
                textDocument: { uri: uri(path) },
              }),
            );
          expect((yield* diagnostics(query)).items[0]?.message).toContain(
            "No SQL definitions",
          );
          const marker = markers().find((f) => !old.has(f))!;
          const initial = statSync(marker).mtimeMs;
          for (const [i, type] of ["UInt32", "UInt64", null].entries()) {
            if (type)
              yield* fs.writeFileString(
                file,
                "CREATE TABLE events (id " + type + ") ENGINE=Memory",
              );
            else yield* fs.remove(file);
            if (!i)
              yield* Effect.sync(() => statSync(marker).mtimeMs).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("50 millis"),
                  until: (m) => m !== initial,
                }),
                Effect.timeout("3 seconds"),
              );
            yield* Effect.tryPromise(() =>
              rpc.sendNotification("workspace/didChangeWatchedFiles", {
                changes: [
                  { uri: uri(i ? file : marker), type: i === 2 ? 3 : 2 },
                ],
              }),
            );
            yield* diagnostics(i === 1 ? consumer : query).pipe(
              Effect.repeat({
                schedule: Schedule.spaced("100 millis"),
                until: ({ items }) =>
                  i === 0
                    ? !items.length
                    : items.some((d) =>
                        d.message.includes(
                          i === 1 ? "bigint" : "No SQL definitions",
                        ),
                      ),
              }),
              Effect.timeout("4 seconds"),
            );
          }
          yield* Effect.tryPromise(() =>
            rpc.sendNotification("textDocument/didClose", { textDocument }),
          );
        }),
    );
    it.effect.each([
      "column rename",
      "malformed seed",
      "missing seed column",
    ] as const)(
      "reports and recovers from a %s in one TypeScript session",
      (scenario) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          // Stay under the fixture so TypeScript resolves its workspace dependencies.
          const cwd = yield* fs.makeTempDirectoryScoped({
            directory: root,
            prefix: ".lsp-",
          });
          for (const entry of ["consumer.ts", "queries", "migrations"])
            yield* fs.copy(join(root, entry), join(cwd, entry));
          const config = yield* fs.readFileString(join(root, "tsconfig.json"));
          yield* fs.writeFileString(
            join(cwd, "tsconfig.json"),
            config.replace("../tsconfig.json", "../../tsconfig.json"),
          );
          const seed = join(
            cwd,
            "migrations/20261218090100_seed_events/001_insert.sql",
          );
          const insert = yield* fs.readFileString(seed);
          // A valid DDL edit must keep the seed valid so only the SELECT breaks.
          const positional = insert.replace("(id, workspace_id, name)", "");
          if (scenario === "column rename")
            yield* fs.writeFileString(seed, positional);
          const rpc = yield* LanguageServer;
          const consumer = join(cwd, "consumer.ts");
          const textDocument = { uri: uri(consumer) };
          const text = yield* fs.readFileString(consumer);
          yield* Effect.tryPromise(() =>
            rpc.sendNotification("textDocument/didOpen", {
              textDocument: {
                ...textDocument,
                version: 1,
                languageId: "typescript",
                text,
              },
            }),
          );
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              rpc.sendNotification("textDocument/didClose", { textDocument }),
            ),
          );
          const diagnostics = Effect.tryPromise(() =>
            rpc.sendRequest<Diagnostics>("textDocument/diagnostic", {
              textDocument: { uri: uri(join(cwd, "queries/get_events.sql")) },
            }),
          );
          expect((yield* diagnostics).items).toEqual([]);
          const ddl = join(
            cwd,
            "migrations/20261218090000_create_events/001_table.sql",
          );
          const original = yield* fs.readFileString(ddl);
          const cases = {
            "column rename": [
              ddl,
              original,
              original.replace("name String", "label String"),
              "UNKNOWN_IDENTIFIER",
            ],
            "malformed seed": [
              seed,
              insert,
              insert + "; SELECT 1",
              "Expected CREATE TABLE",
            ],
            "missing seed column": [
              seed,
              insert,
              insert.replace("name)", "missing)"),
              "NO_SUCH_COLUMN_IN_TABLE",
            ],
          } as const;
          const [file, valid, changed, reason] = cases[scenario];
          for (const [sql, expected] of [
            [changed, reason],
            [valid, null],
          ] as const) {
            yield* fs.writeFileString(file, sql);
            yield* Effect.tryPromise(() =>
              rpc.sendNotification("workspace/didChangeWatchedFiles", {
                changes: [{ uri: uri(file), type: 2 }],
              }),
            );
            yield* diagnostics.pipe(
              Effect.repeat({
                schedule: Schedule.spaced("100 millis"),
                until: ({ items }) =>
                  expected === null
                    ? items.length === 0
                    : items.some(
                        (item) =>
                          item.message.includes("Clickbox analysis failed") &&
                          item.message.includes(expected) &&
                          (file === ddl ||
                            item.message.includes("001_insert.sql")),
                      ),
              }),
              Effect.timeout("5 seconds"),
            );
          }
        }),
    );
  },
);
