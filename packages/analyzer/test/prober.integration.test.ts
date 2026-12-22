import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { createProber } from "../src/prober.ts";

const prober = Effect.fn(function* (source: string, timeout?: number) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: "clickbox-prober-",
  });
  const file = join(directory, "child.mjs");
  yield* fs.writeFileString(file, source);
  const probe = yield* Effect.acquireRelease(
    Effect.sync(() => createProber(file, timeout)),
    (p) => Effect.promise(() => p.close()),
  );
  return {
    close: Effect.promise(() => probe.close()),
    open: (schema: string) => probe.open(schema, [], false),
    explain: (schema: string) =>
      Effect.promise(() =>
        probe.explain(schema, [{ sql: "SELECT 1", params: {} }]),
      ),
  };
});
const echo = `process.on("message", (m) => {
  if ("tables" in m) process.tables = m.tables;
  else process.send({ id: m.id, plans: [process.tables, process.pid] });
});
process.on("disconnect", () => process.exit());`;

it.live("answers for the open schema only", () =>
  Effect.gen(function* () {
    const p = yield* prober(echo);
    expect(yield* p.explain("a")).toBeUndefined();
    p.open("a");
    const [tables, pid] = (yield* p.explain("a"))!;
    expect(tables).toEqual([]);
    p.open("a");
    expect((yield* p.explain("a"))![1]).toBe(pid);
    expect(yield* p.explain("b")).toBeUndefined();
    p.open("b");
    expect(yield* p.explain("a")).toBeUndefined();
    expect((yield* p.explain("b"))![1]).not.toBe(pid);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not retry a schema whose process failed", () =>
  Effect.gen(function* () {
    for (const source of [
      "process.exit(1)",
      "throw Error('no chDB')",
      `process.on("message", () => process.kill(process.pid, "SIGKILL"))`,
    ]) {
      const p = yield* prober(source);
      p.open("a");
      expect(yield* p.explain("a")).toBeUndefined();
      p.open("a");
      expect(yield* p.explain("a")).toBeUndefined();
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("remembers a failed schema after another one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const log = join(directory, "starts");
    // Only the second process works.
    const p =
      yield* prober(`import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "x");
const starts = readFileSync(${JSON.stringify(log)}, "utf8").length;
if (starts !== 2) process.exit(1);
${echo}`);
    p.open("a");
    expect(yield* p.explain("a")).toBeUndefined();
    p.open("b");
    expect(yield* p.explain("b")).toBeDefined();
    p.open("a");
    expect(yield* p.explain("a")).toBeUndefined();
    expect(yield* p.explain("b")).toBeDefined();
    expect(yield* fs.readFileString(log)).toBe("xx");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("gives up on a process that does not answer", () =>
  Effect.gen(function* () {
    const p = yield* prober(`process.on("message", () => {})`, 50);
    p.open("a");
    expect(yield* p.explain("a")).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("closing waits for a stopped process to end", () =>
  Effect.gen(function* () {
    const p = yield* prober(echo);
    p.open("a");
    const pid = Number((yield* p.explain("a"))![1]);
    process.kill(pid, "SIGSTOP");
    // Replacing it must not lose track of it.
    p.open("b");
    yield* p.close;
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("removes the files of a killed process", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const p =
      yield* prober(`import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const made = mkdtempSync(join(tmpdir(), "chdb-"));
writeFileSync(join(made, "data"), "x");
process.on("message", (m) => {
  if ("id" in m) process.send({ id: m.id, plans: [tmpdir(), process.pid] });
});`);
    p.open("a");
    const [directory, pid] = (yield* p.explain("a"))! as [string, number];
    expect(yield* fs.exists(directory)).toBe(true);
    process.kill(pid, "SIGSTOP");
    yield* p.close;
    expect(yield* fs.exists(directory)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
