import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { clickboxJson } from "./fixtures.ts";
import { emptyProject, serverTests } from "./server.ts";

// The server prints a byte that is not UTF-8 as it is. Text cannot hold it, so
// every command must read the definition in another way.
const table = (byte: string) =>
  `CREATE TABLE events (id UInt32, c String DEFAULT '\\x${byte}' COMMENT '\\x${byte}') ENGINE = MergeTree ORDER BY id COMMENT '\\x${byte}'`;
const totals = "CREATE TABLE totals (id UInt32) ENGINE = MergeTree ORDER BY id";
const raw =
  "CREATE TABLE raw (id UInt32, c String) ENGINE = MergeTree ORDER BY id";
const view = (byte: string) =>
  `CREATE MATERIALIZED VIEW totals_mv TO totals AS SELECT id FROM raw WHERE c = '\\x${byte}'`;
const bytes =
  "SELECT hex(default_expression) AS value, hex(comment) AS comment FROM system.columns WHERE database = currentDatabase() AND table = 'events' AND name = 'c'";
const printed = (byte: string) => [{ value: `27${byte}27`, comment: byte }];

serverTests("Definitions with bytes that are not UTF-8", (it) => {
  it.effect(
    "are generated, applied, compared, accepted, restored and pushed",
    () =>
      Effect.gen(function* () {
        const { exec, file, rows, command } = yield* emptyProject;
        const save = (byte: string) =>
          Effect.all([
            file("schema/events.sql", table(byte)),
            file("schema/raw.sql", raw),
            file("schema/totals.sql", totals),
            file("schema/view.sql", view("FF")),
          ]);
        yield* save("FF");
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        expect(yield* rows(bytes)).toEqual(printed("FF"));
        yield* command("INSERT INTO raw VALUES (1, '\\xFF'), (2, '\\xFE')");
        expect(yield* rows("SELECT id FROM totals")).toEqual([{ id: 1 }]);
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });

        yield* save("FE");
        yield* exec(["migrate", "generate", "next"]);
        const { token } = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply", "--confirm", token]);
        expect(yield* rows(bytes)).toEqual(printed("FE"));
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });

        const change = (byte: string) =>
          command(
            `ALTER TABLE events MODIFY COLUMN c String DEFAULT '\\x${byte}'`,
          );
        const value = Effect.map(rows(bytes), (found) => found[0]);
        const confirmed = Effect.fnUntraced(function* (action: string) {
          const { confirmation } = yield* exec(["schema", action]);
          yield* exec(["schema", action, "--confirm", confirmation]);
          return yield* value;
        });
        yield* change("FD");
        yield* exec(["schema", "diff"], /events/);
        expect(yield* confirmed("restore")).toEqual(printed("FE")[0]);
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
        yield* change("FC");
        expect(yield* confirmed("accept")).toMatchObject({ value: "27FC27" });
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
        yield* save("FB");
        expect(yield* confirmed("push")).toMatchObject({ value: "27FB27" });
        yield* exec(["schema", "diff"], /events/);
      }),
    120_000,
  );

  it.effect(
    "are adopted and pulled",
    () =>
      Effect.gen(function* () {
        const live = yield* emptyProject;
        for (const sql of [table("FF"), raw, totals, view("FF")])
          yield* live.command(sql);
        const other = yield* emptyProject;
        yield* other.exec(["migrate", "init"]);
        yield* clickboxJson(
          [
            "schema",
            "pull",
            "--external",
            "--table",
            "events",
            other.migrations,
          ],
          live.url,
          undefined,
          other.cwd,
        );
        const pulled = yield* other.fs.readDirectory(
          join(other.dir, "external"),
        );
        expect(
          yield* other.fs.readFileString(
            join(other.dir, "external", pulled[0]!),
          ),
        ).toContain("DEFAULT '\\xFF' COMMENT '\\xFF'");

        yield* live.fs.remove(join(live.dir, "schema"), { recursive: true });
        yield* live.exec(["migrate", "adopt"]);
        yield* live.exec(["migrate", "adopt", "--apply"]);
        expect(yield* live.exec(["schema", "diff"])).toEqual({ changes: [] });
        // The baseline creates the same definitions somewhere else.
        yield* clickboxJson(
          ["migrate", "apply", live.migrations],
          other.url,
          undefined,
          live.cwd,
        );
        expect(yield* other.rows(bytes)).toEqual(printed("FF"));
      }),
    120_000,
  );
});
