import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Database } from "@clickbox/core";
import { Effect, FileSystem } from "effect";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "vitest";
import range from "../../../../compatibility.json" with { type: "json" };
import { family } from "./child.ts";
import { containerName, serverImage } from "./container.ts";
import { acquire, lockPath } from "./lock.ts";
import { apply, complete, connected } from "./schema.ts";

test("the reference release and other pins use their tested digest", () => {
  const { reference, minimum, pins } = range;
  expect(serverImage()).toEqual({
    release: reference,
    image:
      "clickhouse/clickhouse-server:" +
      reference +
      "@" +
      pins[reference as keyof typeof pins].digest,
  });
  const { version, digest } = pins[minimum as keyof typeof pins];
  expect(serverImage(version)).toEqual({
    release: minimum,
    image: "clickhouse/clickhouse-server:" + version + "@" + digest,
  });
  expect(serverImage("26.5.1.10")).toEqual({
    release: "26.5",
    image: "clickhouse/clickhouse-server:26.5.1.10",
  });
});

test("each checkout has its own container", () => {
  expect(containerName("/a")).toMatch(/^clickbox-dev-[0-9a-f]{12}$/);
  expect(containerName("/a")).not.toBe(containerName("/b"));
  expect(lockPath("/a")).not.toBe(lockPath("/b"));
});

test("only what the command started is stopped in a shared group", () => {
  const all = [
    { pid: 10, parent: 5, group: 10 }, // the script that runs clickbox dev
    { pid: 11, parent: 10, group: 10 }, // clickbox dev
    { pid: 12, parent: 10, group: 10 }, // tee
    { pid: 13, parent: 1, group: 10 }, // an orphan of the script
    { pid: 19, parent: 11, group: 10 }, // the command
    { pid: 20, parent: 19, group: 10 },
    { pid: 21, parent: 1, group: 10 }, // its orphan, which is marked
    { pid: 22, parent: 21, group: 10 },
    { pid: 23, parent: 19, group: 23 }, // detached itself
  ];
  expect(family(all, 10, (pid) => pid === 19 || pid === 21)).toEqual([
    19, 20, 21, 22,
  ]);
});

it.effect("a reset between two reads hides the address", () =>
  Effect.gen(function* () {
    const row = (position: number, phase: string) => ({
      position,
      phase,
      statements: "[]",
    });
    // What the history says before and after the look at the database.
    const answer = (...history: unknown[]) =>
      complete.pipe(
        Effect.provideService(Database, {
          rows: (sql: string) =>
            Effect.sync(() =>
              sql.includes("system.") ? [{ name: "it" }] : [history.shift()],
            ),
          command: () => Effect.void,
          append: () => Effect.void,
        }),
      );
    expect(yield* answer(row(2, "applied"), row(2, "applied"))).toBe(true);
    expect(yield* answer(row(2, "applied"), row(3, "creating"))).toBe(false);
    expect(yield* answer(row(2, "applied"), row(4, "applied"))).toBe(false);
  }),
);

it.live("a write without an answer is reported and not repeated", () =>
  Effect.gen(function* () {
    const writes: string[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const server = createServer((request, response) => {
          let body = "";
          request.on("data", (data) => (body += data));
          request.on("end", () => {
            const sql =
              (new URL(request.url!, "http://a").searchParams.get("query") ??
                "") + body;
            // A new server with a history table and nothing else.
            if (sql.includes("countIf"))
              return response.end('{"marked":1,"tables":0}\n');
            if (sql.includes("clickbox_dev.project"))
              return response.end('{"id":"ours","project":"/a"}\n');
            if (sql.startsWith("SELECT"))
              return response.end(
                sql.includes("system.tables") ? '{"name":"applied"}\n' : "",
              );
            writes.push(sql.slice(0, 15));
            if (sql.startsWith("CREATE DATABASE")) request.socket.destroy();
            else response.end();
          });
        }).listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
    );
    const { port } = server.address() as AddressInfo;
    const target = {
      id: "",
      port: String(port),
      password: "",
      url: new URL("http://default@127.0.0.1:" + port),
      marker: { id: "ours", project: "/a" },
    };
    const failure = yield* apply(
      target,
      { statements: [], notes: [], tables: [] },
      "keep",
      () => true,
    ).pipe(connected(target), Effect.flip);
    expect(String(failure)).toContain("may have run this statement");
    expect(String(failure)).toContain("database is incomplete");
    expect(writes).toEqual(["INSERT INTO cli", "CREATE DATABASE"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a lock is exclusive until its scope closes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = join(yield* fs.makeTempDirectoryScoped(), "new", "dev.lock");
    yield* Effect.gen(function* () {
      expect(yield* acquire(path)).toBe(true);
      expect(yield* acquire(path)).toBe(false);
    }).pipe(Effect.scoped);
    expect(yield* acquire(path)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a killed owner does not keep its lock", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const path = join(dir, "dev.lock");
    const owner = join(dir, "owner.mjs");
    yield* fs.writeFileString(
      owner,
      `import { DatabaseSync } from "node:sqlite";
globalThis.file = new DatabaseSync(${JSON.stringify(path)});
file.exec("BEGIN EXCLUSIVE");
setInterval(() => {}, 1000);
process.send("ready");`,
    );
    const child = fork(owner);
    yield* Effect.callback<void>((resume) => {
      child.once("message", () => resume(Effect.void));
    });
    expect(yield* acquire(path)).toBe(false);
    yield* Effect.callback<void>((resume) => {
      child.once("exit", () => resume(Effect.void));
      child.kill("SIGKILL");
    });
    expect(yield* acquire(path)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
