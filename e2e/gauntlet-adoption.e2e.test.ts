import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { bets } from "./gauntlet/model.ts";
import { openEditor } from "./gauntlet/editor.ts";
import { perDay, project } from "./gauntlet/project.ts";
import { emptyProject, serverTests } from "./server.ts";

serverTests("Gauntlet adoption", (it) => {
  it.effect(
    "other projects adopt, rebuild, read and edit the evolved schema",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { fs, approve } = p;
        yield* p.cli(["init"]);
        yield* p.created;
        yield* p.bet(0, 2000);
        yield* p.evolve;
        yield* approve("migrate", "apply");
        const all = bets(0, 2000);

        // Adopt the result into a second project, and rebuild it elsewhere.
        const twin = yield* emptyProject;
        yield* twin.fs.remove(join(twin.dir, "schema"), { recursive: true });
        const adopt = (...args: string[]) =>
          clickboxJson([...args, twin.migrations], p.url, undefined, twin.cwd);
        yield* adopt("migrate", "adopt");
        yield* adopt("migrate", "adopt", "--apply");
        expect((yield* adopt("schema", "diff")).changes).toEqual([]);
        const { confirmation } = yield* twin.exec(["migrate", "plan"]);
        yield* twin.exec(["migrate", "apply", "--confirm", confirmation]);
        yield* twin.exec(["migrate", "check"]);
        expect((yield* twin.exec(["schema", "diff"])).changes).toEqual([]);
        yield* twin.command(
          `INSERT INTO bets (id, player, at, stake, dice) SELECT id, player, at, stake, dice FROM ${p.database}.bets`,
        );
        expect(
          yield* twin.rows(
            "SELECT day, toString(sum(bets)) AS bets FROM days GROUP BY day ORDER BY day",
          ),
        ).toEqual(perDay(all));

        // Push skips history, so the twin then differs from its migrations.
        const comment = "COMMENT 'pushed; not migrated'";
        const months = join(twin.dir, "schema/months.sql");
        yield* fs.writeFileString(
          months,
          (yield* fs.readFileString(months))
            .trim()
            .replace(/;?$/, " " + comment),
        );
        const push = yield* twin.exec(["schema", "push"]);
        yield* twin.exec(["schema", "push", "--confirm", push.confirmation]);
        expect(
          yield* twin.rows(
            "SELECT comment FROM system.tables WHERE database = currentDatabase() AND name = 'months'",
          ),
        ).toEqual([{ comment: "pushed; not migrated" }]);
        yield* twin.exec(["schema", "diff"], /months/);

        // Another team reads three of the tables without managing them.
        const other = yield* emptyProject;
        yield* other.exec(["migrate", "init"]);
        yield* fs.remove(join(other.dir, "schema"), { recursive: true });
        yield* fs.copy(join(p.dir, "queries"), join(other.dir, "queries"));
        for (const table of ["bets", "players", "hours"])
          yield* clickboxJson(
            [
              "schema",
              "pull",
              "--external",
              "--table",
              table,
              other.migrations,
            ],
            p.url,
            undefined,
            other.cwd,
          );
        yield* p.cli(["check", "-p", other.dir, "--offline"]);

        // The editor sees the widened column. It cannot preview a row with a
        // UInt256, see gauntlet-gaps.e2e.test.ts.
        const text = (yield* fs.readFileString(
          join(p.dir, "queries/everything.sql"),
        )).replace(/^.*AS richest,\n/m, "");
        const editor = yield* openEditor(p.dir, "queries/everything.sql");
        yield* editor.edit(text);
        yield* editor.diagnostics((found) => found.toEqual([]));
        const preview = yield* editor.hover(text.split("\n").indexOf("SELECT"));
        expect(preview).toContain("seat: bigint");
        expect(preview).toContain("luck: number | null");
        yield* editor.edit(text.replace("b.pips", "b.pip"));
        yield* editor.diagnostics((found) =>
          found.toMatchObject([
            { message: expect.stringContaining("UNKNOWN_IDENTIFIER") },
          ]),
        );
      }),
    120_000,
  );
});
