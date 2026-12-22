import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { fork } from "node:child_process";
import { join } from "node:path";
import { test } from "vitest";
import range from "../../../../compatibility.json" with { type: "json" };
import { leftovers } from "./child.ts";
import { containerName, serverImage } from "./container.ts";
import { acquire, lockPath } from "./lock.ts";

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
});

test("only what the command started is stopped in a shared group", () => {
  const all = [
    { pid: 10, parent: 5, group: 10 }, // the script that runs clickbox dev
    { pid: 11, parent: 10, group: 10 }, // clickbox dev
    { pid: 12, parent: 10, group: 10 }, // tee
    { pid: 20, parent: 1, group: 10 }, // a child of the command, now orphaned
    { pid: 21, parent: 20, group: 10 },
    { pid: 22, parent: 10, group: 10 }, // started later by the script
    { pid: 23, parent: 22, group: 10 },
    { pid: 24, parent: 11, group: 10 }, // ps
    { pid: 30, parent: 1, group: 30 },
  ];
  const group = { id: 10, before: [10, 11, 12] };
  expect(leftovers(all, 19, group)).toEqual([20, 21]);
  const command = { pid: 19, parent: 11, group: 10 };
  const inner = { pid: 25, parent: 19, group: 10 };
  expect(leftovers([...all, command, inner], 19, group)).toEqual([
    20, 21, 19, 25,
  ]);
});

it.effect("a lock is exclusive until its scope closes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = lockPath(yield* fs.makeTempDirectoryScoped());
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
