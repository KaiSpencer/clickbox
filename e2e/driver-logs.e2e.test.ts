import { expect } from "vitest";
import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { rpcServer } from "../tests/integration/rpc.ts";
import { openEditor } from "./gauntlet/editor.ts";
import { cli } from "./fixtures.ts";
import { fixture, serverTests } from "./server.ts";

const literal = "literal-4711";
const value = "parameter-4712";
const broken = `SELECT missing FROM events WHERE '${literal}' = {name:String}\n`;

const project = Effect.gen(function* () {
  const base = yield* fixture;
  yield* base.fs.makeDirectory(join(base.dir, "queries"));
  yield* base.file("queries/broken.sql", broken);
  yield* base.file("queries/valid.sql", "SELECT id FROM events\n");
  const url = (level: string) => {
    const target = new URL(base.url);
    target.searchParams.set("log_level", level);
    return target.href;
  };
  return {
    ...base,
    url,
    start: (level: string, ...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [cli, ...args],
        {
          cwd: base.cwd,
          encoding: "utf8",
          env: { ...process.env, CLICKBOX_URL: url(level) },
        },
      );
      return { status, stdout, stderr };
    },
  };
});

const clean = (output: string) => {
  for (const hidden of ["@clickhouse/client", literal, value, "log.level"])
    expect(output).not.toContain(hidden);
};

serverTests("log_level in CLICKBOX_URL", (it) => {
  it.effect("does not make commands print SQL, values or driver logs", () =>
    Effect.gen(function* () {
      const p = yield* project;
      for (const level of ["ERROR", "INFO", "TRACE"]) {
        const params = ["--params", JSON.stringify({ name: value })];
        const failed = p.start(
          level,
          "explain",
          "queries/broken.sql",
          ...params,
        );
        expect(failed.status).toBe(1);
        expect(failed.stderr).toContain("UNKNOWN_IDENTIFIER");
        clean(failed.stdout + failed.stderr);
        for (const [status, ...args] of [
          [0, "explain", "queries/valid.sql", "--json"],
          [1, "check", "--live", "--json", "queries"],
          [0, "migrate", "status", "--json"],
        ] as const) {
          const result = p.start(level, ...args);
          expect(result.status, result.stdout + result.stderr).toBe(status);
          expect(() => JSON.parse(result.stdout)).not.toThrow();
          clean(result.stdout + result.stderr);
        }
      }
    }),
  );

  it.effect("keeps the other parameters of the URL", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const start = (extra: string) => {
        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          [cli, "migrate", "status", "--json"],
          {
            cwd: p.cwd,
            encoding: "utf8",
            env: { ...process.env, CLICKBOX_URL: p.url("INFO") + extra },
          },
        );
        return { status, output: stdout + stderr };
      };
      // The server refuses this setting, so it has to have been sent.
      expect(start("&clickhouse_setting_no_such_setting=1")).toMatchObject({
        status: 1,
        output: expect.stringContaining("UNKNOWN_SETTING"),
      });
      expect(start("&no_such_parameter=1")).toMatchObject({
        status: 1,
        output: expect.stringContaining("no_such_parameter"),
      });
    }),
  );

  it.effect("leaves the protocol of the mapper intact", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const env = { CLICKBOX_URL: p.url("TRACE") };
      const mapper = yield* rpcServer(
        [join(dirname(cli), "server.js")],
        env,
        process.execPath,
        p.dir,
      );
      let protocol = "";
      mapper.child.stdout.on("data", (chunk: Buffer) => {
        protocol += chunk.toString();
      });
      mapper.rpc.listen();
      yield* mapper.request("openProject", {
        projectHandle: "p",
        configFileName: join(p.dir, "tsconfig.json"),
        options: { source: "live" },
      });
      const transform = (content: string) =>
        mapper.request<{ diagnostics?: { messageText: string }[] }>(
          "transform",
          { projectHandle: "p", content },
        );
      const valid = yield* transform("SELECT id FROM events");
      expect(valid.diagnostics ?? []).toEqual([]);
      const failed = yield* transform(broken);
      expect(failed.diagnostics?.[0]?.messageText).toContain(
        "UNKNOWN_IDENTIFIER",
      );
      expect(protocol).toMatch(/^Content-Length: /);
      clean(protocol + mapper.stderr());
    }),
  );

  it.effect("leaves the protocol of the language server intact", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const env = { CLICKBOX_URL: p.url("TRACE") };
      // The language server only checks files of a configured project.
      expect(p.start("INFO", "init").status).toBe(0);
      const editor = yield* openEditor(p.dir, "queries/broken.sql", env);
      let protocol = "";
      editor.child.stdout.on("data", (chunk: Buffer) => {
        protocol += chunk.toString();
      });
      yield* editor.edit(broken);
      yield* editor.diagnostics((found) =>
        found.toEqual([
          expect.objectContaining({
            message: expect.stringContaining("UNKNOWN_IDENTIFIER"),
          }),
        ]),
      );
      expect(protocol).toMatch(/^Content-Length: /);
      clean(protocol + editor.stderr());
    }),
  );
});
