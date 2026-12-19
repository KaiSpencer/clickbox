import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { platform } from "@clickbox/core/platform";
import { parseSql } from "@clickbox/core/parser";
import { join } from "node:path";
import { generate } from "../src/generate.ts";
import { validateBounds } from "../src/backfill.ts";
import { reconstruct, definitions } from "../src/schema.ts";
import { load } from "../src/source.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  const schema = join(dir, "schema");
  yield* fs.makeDirectory(join(schema, "tables"), { recursive: true });
  const file = join(schema, "tables", "events.sql");
  const sql =
    "CREATE TABLE events (id UInt32, country String) ENGINE=MergeTree ORDER BY id;";
  yield* fs.writeFileString(file, sql);
  return { dir, root, fs, schema, file, sql };
});
it.live(
  "reconstructs equivalent states from cold, warm, moved and corrupted cache inputs",
  () =>
    Effect.gen(function* () {
      const { dir, root, fs, schema, file, sql } = yield* fixture;
      const generated = yield* generate(root, "init", {});
      expect(generated.sql).toHaveLength(1);
      const history = yield* load(root);
      const cold = yield* reconstruct(history);
      expect(yield* reconstruct(history, root)).toEqual(cold);
      expect(yield* reconstruct(history, root)).toEqual(cold);
      const cache = join(dir, ".clickbox", "cache");
      for (const f of yield* fs.readDirectory(cache))
        yield* fs.writeFileString(join(cache, f), "{");
      expect(yield* reconstruct(history, root)).toEqual(cold);
      yield* fs.rename(file, join(schema, "moved.sql"));
      expect((yield* generate(root, "noop", {})).path).toBeNull();
      yield* fs.writeFileString(
        join(schema, "moved.sql"),
        sql.replace("country String", "country String, label String"),
      );
      expect((yield* generate(root, "new", { preview: true })).sql).toEqual([
        "ALTER TABLE events ADD COLUMN label String;",
      ]);
      expect(yield* load(root)).toEqual(history);
    }).pipe(Effect.provide(platform)),
);
it.live.each([
  ["id UInt32, country UInt32", "Type changes"],
  ["country String, id UInt32", "Cannot reproduce"],
  ["id UInt32", "stored values"],
  ["id UInt32, title String", "Possible rename"],
])("refuses unsafe or ambiguous generation for %s", ([columns, reason]) =>
  Effect.gen(function* () {
    const { root, fs, file, sql } = yield* fixture;
    yield* generate(root, "initial", {});
    yield* fs.writeFileString(
      file,
      sql.replace("id UInt32, country String", columns!),
    );
    const error = yield* Effect.flip(generate(root, "change", {}));
    expect(String(error)).toContain(reason);
    expect(yield* load(root)).toHaveLength(1);
  }).pipe(Effect.provide(platform)),
);
it.live("refuses duplicate definitions even in a different file", () =>
  Effect.gen(function* () {
    const { schema, fs, sql } = yield* fixture;
    yield* fs.writeFileString(join(schema, "also.sql"), sql);
    expect(String(yield* Effect.flip(definitions(schema)))).toContain(
      "Duplicate",
    );
  }).pipe(Effect.provide(platform)),
);

const query =
  "INSERT INTO dst SELECT id FROM src WHERE id >= {from:UInt64} AND id < {to:UInt64}";
it.effect.each([
  query.replace("dst", "other.dst"),
  query.replace("src", "other.src"),
  query.replace("id <", "other <"),
  query.replace("id <", "id <="),
  query.replace("AND", "OR"),
  query.replace("from:", "start:"),
  query + " UNION ALL SELECT id FROM src",
  query + " OR 1=1",
  query.replace("src", "src JOIN other USING id"),
])("rejects unsafe batch shape %s", (sql) =>
  Effect.gen(function* () {
    expect(validateBounds(yield* parseSql(sql), "src", "dst")).toBe(false);
  }),
);

it.live(
  "generates and replays tuple additions and detects nested scale drift",
  () =>
    Effect.gen(function* () {
      const { root, file, sql, fs } = yield* fixture;
      yield* generate(root, "initial", {});
      const next = sql.replace(
        "country String",
        "country String, payload Tuple(created DateTime64(6, 'UTC'), prices Array(Nullable(Decimal(18, 2))))",
      );
      yield* fs.writeFileString(file, next);
      const added = yield* generate(root, "payload", {});
      expect(added.sql[0]).toContain("ADD COLUMN payload Tuple(");
      expect((yield* generate(root, "noop", {})).path).toBeNull();
      yield* fs.writeFileString(file, next.replace("18, 2", "18, 3"));
      expect(
        String(yield* Effect.flip(generate(root, "changed", {}))),
      ).toContain("Type changes");
    }).pipe(Effect.provide(platform)),
);
