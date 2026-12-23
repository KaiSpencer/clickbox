import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJob } from "./backfill.ts";
import { definitions } from "./schema.ts";
import { externalSteps, load, readSteps } from "./source.ts";

const table = (value: string) =>
  Buffer.from(
    `CREATE TABLE t (id UInt64, s String DEFAULT '${value}') ENGINE = MergeTree ORDER BY id;\n`,
    "latin1",
  );
const name = "20260101000000_t";
const project = Effect.fn(function* (files: Record<string, Uint8Array>) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(join(root, "migrations"));
  for (const [file, bytes] of Object.entries(files)) {
    yield* fs.makeDirectory(join(root, file, ".."), { recursive: true });
    yield* fs.writeFile(join(root, file), bytes);
  }
  return join(root, "migrations");
});
const reason = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.flip, Effect.map(String));

it.layer(NodeServices.layer)("SQL files that are not UTF-8", (it) => {
  it.effect("are refused by name and position", () =>
    Effect.gen(function* () {
      const position = "0xFF at line 1, column 46 is not UTF-8";
      const link = "/docs/migrations/#files-that-are-not-utf-8";
      const migration = yield* project({
        [`migrations/${name}/migration.sql`]: table("\xff"),
      });
      const error = yield* reason(load(migration));
      expect(error).toContain(`${name}/migration.sql: The byte ${position}`);
      expect(error).toContain(link);
      for (const directory of ["schema", "external"]) {
        const root = yield* project({ [directory + "/t.sql"]: table("\xff") });
        const error = yield* reason(
          directory === "schema"
            ? definitions(join(root, "../schema"))
            : externalSteps(root),
        );
        expect(error).toContain(
          (directory === "schema" ? " " : " ../external/") +
            `t.sql: The byte ${position}`,
        );
        // Nothing runs these as they are, so there is nothing to keep.
        expect(error).not.toContain(link);
      }
    }),
  );

  it.effect("are all named at once", () =>
    Effect.gen(function* () {
      const root = yield* project({
        [`migrations/${name}/migration.sql`]: table("\xff"),
        "migrations/20260102000000_u/001_ok.sql": table("a"),
        "migrations/20260102000000_u/002_bad.sql": Buffer.of(0x0a, 0xe9),
        "schema/deep/t.sql": Buffer.of(0xfe),
        "backfills/a/verify.sql": Buffer.of(0x20, 0x80),
        "backfills/a/backfill.json": Buffer.of(0xff),
        "elsewhere/t.sql": Buffer.of(0xff),
      });
      const error = yield* reason(load(root));
      expect(error).toContain(
        " in migrations/20260102000000_u/002_bad.sql (0xE9 at line 2, column 1), schema/deep/t.sql (0xFE at line 1, column 1), backfills/a/verify.sql (0x80 at line 1, column 2). ",
      );
      expect(error.split(name)).toHaveLength(2);
      expect(error).not.toMatch(/001_ok|json|elsewhere/);
    }),
  );

  it.effect("keep the checksum of 0.8.0 when repaired as documented", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // The digest is what clickbox-cli 0.8.0 recorded when it applied this.
      // Sequences that are cut off give one character for several bytes.
      const bytes = Buffer.from(
        "efbbbf2d2d20636166e90d0a435245415445205441424c452074202869642055496e7436342c207320537472696e672044454641554c542027fffe20e28220f09f8e2120c3a920eda080272920454e47494e45203d204d6572676554726565204f524445522042592069643b0d0a",
        "hex",
      );
      const digest =
        "05313357beaf180be19ea792d4c16c4d5984cccfdbbe0f9cad6af6d470642229";
      const file = `migrations/${name}/migration.sql`;
      const valid = Buffer.from("\uFEFFSELECT 'é\uFFFD🎲'\r\n\n");
      const other = 'it\'s "a b" $c/valid.sql';
      const root = yield* project({ [file]: bytes, [other]: valid });
      const before = yield* readSteps(root, [[name + "/migration.sql"]], true);
      expect(before).toMatchObject([{ digest }]);
      const [, script] = /^node -e "(.*?)" "migrations/m.exec(
        readFileSync("docs/migrations.md", "utf8"),
      )!;
      const { status } = spawnSync(process.execPath, [
        "-e",
        script!,
        join(root, "..", file),
        join(root, "..", other),
      ]);
      expect(status).toBe(0);
      expect(yield* load(root)).toEqual(before);
      expect(Buffer.from(yield* fs.readFile(join(root, "..", other)))).toEqual(
        valid,
      );
    }),
  );

  it.effect("do not include a real replacement character or a mark", () =>
    Effect.gen(function* () {
      const file = `migrations/${name}/migration.sql`;
      const [plain] = yield* load(yield* project({ [file]: table("a") }));
      const text = table("a").toString();
      const [marked] = yield* load(
        yield* project({ [file]: Buffer.from("\uFEFF" + text) }),
      );
      expect(marked).toEqual(plain);
      const [real] = yield* load(
        yield* project({
          [file]: Buffer.from(text.replace("'a'", "'\uFFFD'")),
        }),
      );
      expect(real!.sql).toContain("'\uFFFD'");
    }),
  );

  it.effect.each(["backfill.sql", "verify.sql"])("%s of a job", (file) =>
    Effect.gen(function* () {
      const job = {
        "backfill.json": JSON.stringify({
          source: "a",
          destination: "b",
          from: 0,
          to: 10,
          batchSize: 5,
        }),
        "backfill.sql":
          "INSERT INTO b SELECT id FROM a WHERE id >= {from:UInt64} AND id < {to:UInt64}",
        "verify.sql": "SELECT {from:UInt64} < {to:UInt64} AS ok",
      };
      const root = yield* project(
        Object.fromEntries(
          Object.entries(job).map(([part, text]) => [
            "backfills/copy/" + part,
            Buffer.from(text + (part === file ? " -- \xe9" : ""), "latin1"),
          ]),
        ),
      );
      const error = yield* reason(readJob(root, "copy"));
      expect(error).toContain(
        `backfills/copy/${file}: The byte 0xE9 at line 1`,
      );
      expect(error).toContain("#files-that-are-not-utf-8");
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(join(root, "../backfills/copy", file));
      expect(yield* reason(readJob(root, "copy"))).toContain("Missing " + file);
    }),
  );
});
