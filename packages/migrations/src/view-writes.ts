import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";
import type { MigrationSteps } from "./source.ts";

const queries = Schema.Array(Schema.Struct({ query: Schema.String }));
const columns = Schema.Array(
  Schema.Struct({ name: Schema.String, type: Schema.String }),
);

const quoteIdentifier = (name: string) =>
  "`" + name.replace(/[\\`]/g, "\\$&") + "`";

// ClickHouse creates a view whose results cannot be converted to the types of
// its destination, and then refuses every insert into the source. Ask it to
// plan the write without any rows. Run this only in a disposable chDB session,
// after the last statement: a broken view that a later migration drops must not
// block that migration.
export const checkViewWrites = Effect.fn("Schema.checkViewWrites")(function* (
  steps: MigrationSteps,
) {
  const db = yield* Database;
  const views = new Map(
    steps.flatMap((s) => (s.kind === "view" ? [[s.target, s] as const] : [])),
  );
  let unwritable: ReturnType<typeof fault> | undefined;
  for (const [name, step] of views) {
    const [view] = yield* db
      .rows(
        "SELECT as_select AS query FROM system.tables WHERE database = currentDatabase() AND engine = 'MaterializedView' AND name = {name:String}",
        { name },
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(queries)));
    if (!view) continue;
    const describe = (source: string) =>
      db
        .rows("DESCRIBE TABLE " + source)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(columns)));
    const source = "(" + view.query + ")";
    const destination = quoteIdentifier(step.destination);
    const outputs = yield* describe(source);
    const writes = (list: typeof outputs, from = source) => {
      const names = list.map((c) => quoteIdentifier(c.name)).join(", ");
      return db
        .command(
          `INSERT INTO ${destination} (${names}) SELECT ${names} FROM ${from} LIMIT 0`,
        )
        .pipe(Effect.isSuccess);
    };
    if (yield* writes(outputs)) continue;
    // An insert into the destination also runs the views that read from it. If
    // the table cannot take its own rows, one of those views is at fault.
    if (!(yield* writes(outputs, destination))) {
      unwritable ??= fault(
        step.path,
        `View ${name} writes to ${step.destination}, which cannot take new rows. A view must not lead back to its own source table. Every insert into the source table would fail.`,
      );
      continue;
    }
    const types = yield* describe(destination);
    for (const output of outputs)
      if (!(yield* writes([output])))
        return yield* fault(
          step.path,
          `View ${name} returns ${output.name} as ${output.type}, which ClickHouse cannot convert to ${types.find((c) => c.name === output.name)?.type ?? "its type"} in ${step.destination}. Every insert into the source table would fail.`,
        );
    return yield* fault(
      step.path,
      `ClickHouse cannot write what view ${name} returns to ${step.destination}. Every insert into the source table would fail.`,
    );
  }
  if (unwritable) return yield* unwritable;
});
