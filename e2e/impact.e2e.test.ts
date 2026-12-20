import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { command, insert } from "clickbox";
import { emptyProject, serverTests, connect } from "./server.ts";
import { run } from "./fixtures.ts";

serverTests("Application impact", (it) => {
  it.effect(
    "compares live metadata without applying the candidate and round trips widened inputs",
    () =>
      Effect.gen(function* () {
        const {
          dir,
          fs,
          file,
          url,
          command: execute,
          rows,
          addMigration,
        } = yield* emptyProject;
        const old = "CREATE TABLE events (id UInt32) ENGINE=Memory";
        const next = old.replace("UInt32", "UInt64");
        yield* execute(old);
        yield* execute("CREATE TABLE unmanaged (id String) ENGINE=Memory");
        yield* fs.makeDirectory(join(dir, "queries"));
        yield* file("schema/events.sql", next);
        yield* file("queries/read.sql", "SELECT id FROM events");
        const reader = new URL(url);
        reader.username = "cb_reader";
        const check = (base: string) =>
          run(
            [
              "node",
              "../packages/cli/dist/index.js",
              "check",
              "-p",
              dir,
              "--source",
              "desired",
              "--compare",
              base,
              "--json",
            ],
            process.env.CLICKBOX_E2E_URL &&
              process.env.CLICKBOX_E2E_FIXTURE_USERS !== "1"
              ? url
              : reader.href,
          ).pipe(Effect.map((r) => JSON.parse(r!.stdout).impact));
        const impact = yield* check("live");
        expect(impact.objects).toMatchObject([
          {
            name: "events",
            columns: [{ column: "id", before: "UInt32", after: "UInt64" }],
          },
        ]);
        expect(
          yield* rows(
            "SELECT name FROM system.tables WHERE database=currentDatabase() ORDER BY name",
          ),
        ).toEqual([{ name: "events" }, { name: "unmanaged" }]);
        const sink = "CREATE TABLE sink (id UInt32) ENGINE=Memory";
        const view =
          "CREATE MATERIALIZED VIEW mv TO sink AS SELECT id FROM events";
        yield* execute(sink);
        yield* execute(view);
        yield* file("schema/sink.sql", sink);
        yield* file("schema/mv.sql", view);
        const withView = yield* check("live");
        expect(withView.views).toMatchObject([
          {
            name: "mv",
            before: { source: "events", destination: "sink" },
            after: { review: ["id UInt64 → UInt32 destination"] },
          },
        ]);
        yield* execute("DROP VIEW mv");
        yield* fs.remove(join(dir, "schema/mv.sql"));
        yield* fs.remove(join(dir, "schema/sink.sql"));
        yield* execute("DROP TABLE events");
        yield* execute(next);
        const client = yield* connect(url);
        const id = 4294967296n;
        yield* Effect.tryPromise(() =>
          command("INSERT INTO events (id) SELECT {id:UInt64}", {
            id: "UInt64",
          }).execute(client, { id }),
        );
        yield* Effect.tryPromise(() =>
          insert("events", ["id"]).insert(client, [{ id }]),
        );
        expect(yield* rows("SELECT toString(id) AS value FROM events")).toEqual(
          [{ value: String(id) }, { value: String(id) }],
        );
        yield* addMigration("initial", next);
        expect((yield* check("history")).objects).toEqual([]);
      }),
  );
});
