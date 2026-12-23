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
      const root = yield* project({
        [`migrations/${name}/migration.sql`]: table("\xff"),
        "schema/t.sql": table("\xff"),
        "external/t.sql": table("\xff"),
      });
      const migration = yield* reason(load(root));
      expect(migration).toContain(
        `${name}/migration.sql: The byte ${position}`,
      );
      expect(migration).toContain(link);
      for (const error of [
        yield* reason(definitions(join(root, "../schema"))),
        yield* reason(externalSteps(root)),
      ]) {
        expect(error).toContain(`t.sql: The byte ${position}`);
        // Neither of these is ever run as it is.
        expect(error).not.toContain(link);
      }
    }),
  );

  it.effect("keep their checksum when repaired as documented", () =>
    Effect.gen(function* () {
      const file = `migrations/${name}/migration.sql`;
      // Sequences that are cut off give one character for several bytes.
      const root = yield* project({
        [file]: table("\xff\xfe \xe2\x82 \xf0\x9f\x8e! \xc3\xa9 \xed\xa0\x80"),
      });
      const before = yield* readSteps(root, [[name + "/migration.sql"]], true);
      const [, command] = /```sh\n(node -e .*)\n```/.exec(
        readFileSync("docs/migrations.md", "utf8"),
      )!;
      const [, script] = /^node -e "(.*)" /.exec(command!)!;
      expect(
        spawnSync(process.execPath, ["-e", script!, join(root, "..", file)])
          .status,
      ).toBe(0);
      expect(yield* load(root)).toEqual(before);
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
      expect(error).toContain(`copy/${file}: The byte 0xE9 at line 1`);
      expect(error).toContain("#files-that-are-not-utf-8");
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(join(root, "../backfills/copy", file));
      expect(yield* reason(readJob(root, "copy"))).toContain("Missing " + file);
    }),
  );
});
