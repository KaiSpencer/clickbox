import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { inPlaceChanges } from "../src/desired.ts";
import { checkDesired, generate } from "../src/generate.ts";
import { createRebuild } from "../src/rebuild-create.ts";
import { createMigration, initialize, load } from "../src/source.ts";

const KEY = "a-secret-key";
const hmac = (key = KEY) => `hex(HMAC('sha256', s, '${key}'))`;
const table = (columns = "", order = "id") =>
  `CREATE TABLE t (id UInt32, s String${columns}) ENGINE = MergeTree ORDER BY ${order};`;
const keyed = (key?: string) => `, h String DEFAULT ${hmac(key)}`;
const target =
  "CREATE TABLE d (id UInt32, h String) ENGINE = MergeTree ORDER BY id;";
const view = (value = hmac()) =>
  `CREATE VIEW v AS SELECT id, ${value} AS h FROM t;`;
const writes = (value = hmac()) =>
  `CREATE MATERIALIZED VIEW m TO d AS SELECT id, ${value} AS h FROM t;`;

const project = Effect.fn("Test.project")(function* (
  history: string[],
  desired: string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  yield* fs.makeDirectory(join(dir, "schema"));
  const save = (statements: string[]) =>
    fs.writeFileString(join(dir, "schema/all.sql"), statements.join("\n"));
  yield* save(desired);
  if (history.length) {
    yield* initialize(root);
    yield* createMigration(root, "initial", history.join("\n"));
  }
  // Except for the cache of replayed definitions.
  const files = fs
    .readDirectory(dir, { recursive: true })
    .pipe(
      Effect.map((all) =>
        all.filter((file) => !file.startsWith(".clickbox")).sort(),
      ),
    );
  return { root, save, files };
});
const live = (name: string, test: () => Effect.Effect<void, unknown, any>) =>
  it.live(
    name,
    () => test().pipe(Effect.scoped, Effect.provide(platform)) as never,
    60_000,
  );
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => {
    const text = String((error as Error).message);
    expect(text).toContain("returns [HIDDEN] instead of a value in this");
    expect(text).not.toContain(KEY);
    return text;
  });

live("generate stops before it writes a hidden value", () =>
  Effect.gen(function* () {
    const before = [table(), target];
    for (const [name, desired, options] of [
      ["t", [table(keyed()), target], {}],
      ["v", [...before, view()], {}],
      ["m", [...before, writes()], {}],
      ["v, m", [...before, view(), writes()], {}],
      [
        "t",
        [`${table().slice(0, -1)} TTL toDate(id) + length(${hmac()});`, target],
        {},
      ],
    ] as const) {
      const p = yield* project(before, [...desired]);
      const files = yield* p.files;
      for (const preview of [true, false]) {
        const text = yield* refusal(
          generate(p.root, "next", { ...options, preview, destructive: true }),
        );
        expect(text.split(": ")[0]!.split(", ").sort()).toEqual(
          name.split(", ").sort(),
        );
        expect(text).toContain("clickbox migrate create");
      }
      expect(yield* p.files).toEqual(files);
    }
    // Nothing exists yet, not even a project ID.
    const empty = yield* project([], [table(keyed())]);
    yield* refusal(generate(empty.root, "initial", {}));
    expect(yield* empty.files).toEqual(["schema", "schema/all.sql"]);
  }),
);

// Replay runs these with another engine and then puts the name back.
live("a replicated table with a hidden value stops only its own change", () =>
  Effect.gen(function* () {
    const replicated = (columns?: string) =>
      table(columns).replace("= MergeTree", "= ReplicatedMergeTree");
    const p = yield* project([replicated()], [replicated(keyed())]);
    const files = yield* p.files;
    yield* refusal(generate(p.root, "next", {}));
    expect(yield* p.files).toEqual(files);
    const kept = yield* project(
      [replicated(keyed())],
      [replicated(keyed() + ", city String")],
    );
    expect((yield* generate(kept.root, "next", {})).sql).toEqual([
      "ALTER TABLE t ADD COLUMN city String;",
    ]);
  }),
);

live("a migration written by hand is the way out of generate", () =>
  Effect.gen(function* () {
    const p = yield* project(
      [table(), target],
      [table(keyed()), target, view()],
    );
    yield* refusal(generate(p.root, "next", {}));
    const path = yield* createMigration(p.root, "by_hand");
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      path,
      `ALTER TABLE t ADD COLUMN h String DEFAULT ${hmac()};\n${view()}\n`,
    );
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
    expect((yield* generate(p.root, "next", {})).sql).toEqual([]);
  }),
);

live("an object with a hidden value blocks no other change", () =>
  Effect.gen(function* () {
    const all = [table(keyed()), target, view(), writes()];
    const p = yield* project(all, [
      table(keyed() + ", city String"),
      target,
      view(),
      writes(),
      "CREATE TABLE other (id UInt32) ENGINE = MergeTree ORDER BY id;",
    ]);
    const { sql, path } = yield* generate(p.root, "next", {});
    expect(sql).toEqual([
      "ALTER TABLE t ADD COLUMN city String;",
      expect.stringContaining("CREATE TABLE other"),
    ]);
    expect(path).toBeTruthy();
  }),
);

live("rebuild create stops for a hidden value", () =>
  Effect.gen(function* () {
    const p = yield* project([table(keyed())], [table(keyed(), "(id, s)")]);
    const files = yield* p.files;
    expect(yield* refusal(createRebuild(p.root, "t"))).toContain(
      "docs/rebuilds",
    );
    expect(yield* p.files).toEqual(files);
    // The way out that the message names.
    const path = yield* createMigration(p.root, "by_hand");
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      path,
      [
        table(keyed(), "(id, s)").replace("TABLE t", "TABLE t_new"),
        "INSERT INTO t_new (id, s, h) SELECT id, s, h FROM t;",
        "EXCHANGE TABLES t AND t_new;",
        "RENAME TABLE t_new TO t_old;",
      ].join("\n"),
    );
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
  }),
);

live("no caller can write a generated migration with one", () =>
  Effect.gen(function* () {
    const p = yield* project([table()], [table()]);
    const files = yield* p.files;
    yield* refusal(createMigration(p.root, "next", view(hmac("[HIDDEN]"))));
    expect(yield* p.files).toEqual(files);
  }),
);

const named = (list: string[]) =>
  list.map((sql, i) => ({ path: `../schema/${i}.sql`, sql }));
const inPlace = (before: string[], after: string[]) =>
  inPlaceChanges(named(before), named(after));

live("clickbox dev asks for a reset where a key could stay wrong", () =>
  Effect.gen(function* () {
    const base = [table(), target];
    for (const [name, before, after] of [
      // Only the key changes, so the definitions look the same.
      ["t", [table(keyed("old"))], [table(keyed())]],
      ["v", [...base, view(hmac("old"))], [...base, view()]],
      ["m", [...base, writes(hmac("old"))], [...base, writes()]],
      // Another change at the same time must not cover for the key.
      ["t", [table(keyed("old"))], [table(keyed() + ", city String")]],
      ["t", [table()], [table(keyed())]],
      ["v", base, [...base, view()]],
    ] as const) {
      const plan = yield* inPlace([...before], [...after]);
      expect([name, plan]).toEqual([
        name,
        {
          safe: false,
          reasons: [
            expect.stringMatching(
              new RegExp(
                `^${name}: ClickHouse returns \\[HIDDEN\\] .* only in a new database`,
              ),
            ),
          ],
        },
      ]);
      expect(JSON.stringify(plan)).not.toContain(KEY);
    }
  }),
);

live("clickbox dev keeps the rows where the key is right", () =>
  Effect.gen(function* () {
    const base = [table(keyed()), target, view()];
    // It runs the view as written.
    expect(yield* inPlace(base, [...base, writes()])).toMatchObject({
      safe: true,
      statements: [writes()],
    });
    expect(
      yield* inPlace(
        [...base, writes()],
        [
          "-- a comment\n" + base[0],
          ...base.slice(1),
          writes(),
          "CREATE TABLE other (id UInt32) ENGINE = MergeTree ORDER BY id;",
        ],
      ),
    ).toMatchObject({
      safe: true,
      statements: [expect.stringContaining("CREATE TABLE other")],
    });
  }),
);

live("a view that Clickbox cannot check says why", () =>
  Effect.gen(function* () {
    // The hidden form of this has too few arguments to run.
    const encrypted = "hex(encrypt('aes-128-ecb', s, 'a-secret-key-123'))";
    for (const query of [view(encrypted), writes(encrypted)]) {
      const before = [table(), target];
      const p = yield* project(before, [...before, query]);
      expect(yield* refusal(generate(p.root, "next", {}))).toContain(
        "create it outside your migrations.",
      );
    }
    // A default only needs the hand-written migration.
    const keep = table(`, h String DEFAULT ${encrypted}`);
    const p = yield* project(
      [keep],
      [keep, "CREATE TABLE other (id UInt32) ENGINE = MergeTree ORDER BY id;"],
    );
    expect((yield* generate(p.root, "next", {})).sql).toEqual([
      expect.stringContaining("CREATE TABLE other"),
    ]);
  }),
);

live("a view with a key that fails for another reason keeps that reason", () =>
  Effect.gen(function* () {
    const p = yield* project([], [table()]);
    yield* createMigration(
      p.root,
      "initial",
      [
        table(),
        "CREATE VIEW v AS SELECT id, s FROM t;",
        `CREATE VIEW w AS SELECT ${hmac()} AS h FROM v;`,
        "CREATE OR REPLACE VIEW v AS SELECT id FROM t;",
      ].join("\n"),
    );
    const error = yield* Effect.flip(checkDesired(p.root, yield* load(p.root)));
    expect(String((error as Error).message)).toMatch(
      /View w cannot be read after this migration: UNKNOWN_IDENTIFIER s\. Drop the view in this migration, or replace it with CREATE OR REPLACE VIEW\.$/,
    );
  }),
);
