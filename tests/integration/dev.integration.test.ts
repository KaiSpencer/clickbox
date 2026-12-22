import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Schedule } from "effect";
import { join } from "node:path";
import { fingerprint, follow } from "../../packages/cli/src/dev/loop.ts";
import { devServer } from "./dev-server.ts";

const table = (columns: string) =>
  `CREATE TABLE events (${columns}) ENGINE = MergeTree ORDER BY id;\n`;

it.live(
  "after a change without an answer nothing is written until a reset",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const migrations = join(root, "migrations");
      const file = join(root, "schema/events.sql");
      yield* fs.makeDirectory(join(root, "schema"));
      yield* fs.writeFileString(file, table("id UInt64"));

      const applied = [{ path: "events.sql", sql: table("id UInt64") }];
      const { server, writes } = yield* devServer(root, applied);

      const said: string[] = [];
      const { error } = console;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          console.error = (line: string) => void said.push(line);
        }),
        () => Effect.sync(() => void (console.error = error)),
      );
      const heard = (text: string) =>
        Effect.sync(() => said.some((line) => line.includes(text))).pipe(
          Effect.flatMap((found) =>
            found ? Effect.void : Effect.fail(Error(text + said.join("\n"))),
          ),
          Effect.retry({ times: 100, schedule: Schedule.spaced("50 millis") }),
          Effect.andThen(Effect.sync(() => void (said.length = 0))),
        );
      let reset = false;
      yield* follow({
        server,
        migrations,
        seen: fingerprint(migrations),
        applied: { statements: applied, notes: [] },
        damaged: false,
        notes: new Set(),
        // Even this must not delete rows after a failure.
        resetRisky: true,
        keys: {
          take: () => {
            const was = reset;
            reset = false;
            return was;
          },
        },
        usable: Effect.void,
      }).pipe(Effect.forkScoped);

      yield* fs.writeFileString(file, table("id UInt64, a String"));
      yield* heard("may have run this statement");
      const failed = ["INSERT INTO", "ALTER TABLE"];
      expect(writes).toEqual(failed);
      yield* fs.writeFileString(file, table("id UInt64, a String, b String"));
      yield* heard("Not applied, because the database is incomplete.");
      expect(writes).toEqual(failed);

      reset = true;
      yield* heard("Deleted all local rows");
      expect(writes.slice(2)).toEqual([
        "CREATE TABLE",
        "INSERT INTO",
        "DROP DATABASE",
        "CREATE DATABASE",
        "CREATE TABLE",
        "INSERT INTO",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);
