import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cli, root, run } from "../fixtures.ts";
import { emptyProject } from "../server.ts";
import { day, groupBy, type Bet } from "./model.ts";

export const source = join(root, "gauntlet");
export const accepted = ["--allow-destructive", "--preserve-history"];

export const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  const { fs, dir, exec } = p;
  const schema = join(dir, "schema");
  yield* fs.remove(schema, { recursive: true });
  yield* fs.copy(join(source, "v1"), schema);
  for (const path of ["queries", "commands", "app.ts", "model.ts"])
    yield* fs.copy(join(source, path), join(dir, path));
  yield* fs.symlink(join(root, "node_modules"), join(dir, "node_modules"));
  yield* p.file("package.json", '{"type":"module"}');
  yield* p.file(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        strict: true,
        skipLibCheck: true,
        types: ["node"],
        typeRoots: [join(root, "../node_modules/@types")],
        allowImportingTsExtensions: true,
      },
      include: ["app.ts", "queries/*.sql", "commands/*.sql"],
    }),
  );
  const seed = yield* fs.readFileString(join(source, "seed.sql"));
  return {
    ...p,
    schema,
    // Review a plan, then confirm exactly that plan.
    approve: Effect.fn("Gauntlet.approve")(function* (...args: string[]) {
      const { confirmation } = yield* exec(
        args[1] === "apply" ? ["migrate", "plan"] : args,
      );
      expect(confirmation, args.join(" ")).toMatch(/^[0-9a-f]{20}$/);
      return yield* exec([...args, "--confirm", confirmation]);
    }),
    clean: Effect.gen(function* () {
      expect((yield* exec(["schema", "diff"])).changes).toEqual([]);
      yield* exec(["migrate", "check"]);
    }),
    created: Effect.gen(function* () {
      yield* exec(["migrate", "init"]);
      yield* exec(["migrate", "generate", "big_bang"]);
      expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(12);
      yield* p.command(
        "INSERT INTO players SELECT number, ['whale','shrimp',NULL][number % 3 + 1], concat('p🎲\\\\\\'', toString(number)), 1, 0 FROM numbers(20)",
      );
    }),
    // Edit schema/ and write the migration.
    evolve: Effect.gen(function* () {
      yield* fs.copy(join(source, "v2"), schema, { overwrite: true });
      return yield* exec([
        "migrate",
        "generate",
        "evolve",
        ...accepted,
        "--allow-rewrite",
        "--rename",
        "bets.croupier=dealer",
      ]);
    }),
    // Commands that need a process of their own.
    cli: (args: string[], url?: string, failure?: RegExp) =>
      run(["node", cli, ...args], url, failure, dir),
    bet: (from: number, count: number) =>
      p.command(
        seed
          .replace("{from:UInt64}", String(from))
          .replace("{count:UInt64}", String(count)),
      ),
  };
});

export const perDay = (all: readonly Bet[]) =>
  [...groupBy(all, day)]
    .map(([date, own]) => ({ day: date, bets: String(own.length) }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
