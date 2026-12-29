import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rpcServer } from "../../../tests/integration/rpc.ts";
type Opened = {
  watchedFiles: string[];
  optionDiagnostics: { path: string[]; messageText: string; code: number }[];
};
type Transformed = { text: string; diagnostics?: { messageText: string }[] };

const server = Effect.fn(function* (env: NodeJS.ProcessEnv = {}) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({
    prefix: "clickbox-mapper-",
  });
  yield* fs.makeDirectory(join(root, "schema"));
  yield* fs.writeFileString(
    join(root, "schema/events.sql"),
    "CREATE TABLE events (id UInt32) ENGINE=Memory",
  );
  const { child, rpc, request } = yield* rpcServer(
    ["packages/cli/dist/server.js"],
    { CLICKBOX_URL: "", ...env },
  );
  rpc.listen();
  const open = (projectHandle: string, source: string) =>
    request<Opened>("openProject", {
      projectHandle,
      configFileName: join(root, "tsconfig.json"),
      options: { source },
    });
  const transform = (projectHandle: string, content: string) =>
    request<Transformed>("transform", { projectHandle, content });
  return { child, request, open, transform };
});

it.live(
  "reports a mistyped source on the option and keeps serving other projects",
  () =>
    Effect.gen(function* () {
      const { child, open, transform } = yield* server();
      const expected =
        "Expected clickbox-cli options.source to be desired, history or live";
      expect(yield* open("typo", "desire")).toMatchObject({
        watchedFiles: [],
        optionDiagnostics: [
          { path: ["source"], messageText: expected, code: 1 },
        ],
      });
      const failed = yield* transform("typo", "SELECT id FROM events");
      expect(failed.diagnostics?.[0]?.messageText).toContain(expected);
      const valid = yield* open("valid", "desired");
      expect(valid.optionDiagnostics).toEqual([]);
      expect(valid.watchedFiles.at(-1)).toMatch(/membership$/);
      const typed = yield* transform("valid", "SELECT id FROM events");
      expect(typed.diagnostics ?? []).toEqual([]);
      expect(typed.text).toContain("id");
      expect(child.exitCode).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("checks every value that decides a branch and keeps exact rows", () =>
  Effect.gen(function* () {
    const { open, transform } = yield* server();
    yield* open("p", "desired");
    const sql =
      "WITH {up:Bool} AS up SELECT id FROM events ORDER BY if(up, id, 0), id DESC";
    const typed = yield* transform("p", sql);
    expect(typed.diagnostics ?? []).toEqual([]);
    expect(typed.text).toMatch(/id"?: number/);
    expect(typed.text).not.toContain("Record<string, unknown>");
    const failed = yield* transform("p", sql.replace("up, id", "up, ID"));
    expect(failed.diagnostics?.map((d) => d.messageText)).toEqual([
      "Clickbox analysis failed: UNKNOWN_IDENTIFIER ID when up is true",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("opens a saved schema without a writable temporary directory", () =>
  Effect.gen(function* () {
    const { child, request, open } = yield* server({
      TMPDIR: join(tmpdir(), "clickbox-missing-" + crypto.randomUUID()),
    });
    const opened = yield* open("p", "desired");
    expect(opened.optionDiagnostics).toEqual([]);
    expect(opened.watchedFiles.some((f) => f.endsWith("events.sql"))).toBe(
      true,
    );
    expect(opened.watchedFiles.some((f) => f.endsWith("membership"))).toBe(
      false,
    );
    const failure = yield* Effect.flip(request("unknown", {}));
    expect(String(failure.cause)).toContain("Unsupported method: unknown");
    expect(yield* request("initialize", {})).toMatchObject({
      diagnosticSource: "clickbox",
    });
    expect(child.exitCode).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);
