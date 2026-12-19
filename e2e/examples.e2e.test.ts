import { Effect } from "effect";
import { apply } from "@clickbox/migrations";
import { migrations, run } from "./fixtures.ts";
import { database, serverTests } from "./server.ts";

serverTests("Examples", (it) => {
  for (const domain of ["analytics", "billing", "observability"]) {
    it.effect(domain, () =>
      Effect.gen(function* () {
        const { db, url } = yield* database;
        yield* apply(migrations).pipe(Effect.provide(db));
        yield* run(
          [
            "node",
            "--import",
            "clickbox-cli/register",
            `examples/${domain}.ts`,
          ],
          url,
        );
      }),
    );
  }
});
