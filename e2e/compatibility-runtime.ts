import { createClient } from "@clickhouse/client";
import {
  Cursor,
  compileRowBinaryWithNamesAndTypes,
} from "@clickhouse/rowbinary";
import { ClickHouse, QueryError } from "@clickbox/effect";
import type { Query } from "clickbox";
import { Effect, Stream } from "effect";
import { cases } from "./compatibility/cases.ts";
import {
  baseline,
  profileQuery,
  same,
  verifyProfile,
} from "./compatibility/profile.ts";

type Values = Record<string, string | bigint | number>;
const client = createClient({
  url: process.env.CLICKBOX_URL!,
  clickhouse_settings: baseline,
});
const info = process.argv[2]!;
let stage = info + " runtime profile";
try {
  const response = await client.query({
    query: profileQuery,
    format: "JSONEachRow",
  });
  verifyProfile(await response.json(), "server", info);
  for (const fixture of cases) {
    const context = info + " queries/" + fixture.file;
    stage = context + " import";
    const query: Query<Values, Values> = (
      await import("./queries/" + fixture.file)
    ).default;
    same(query.params, fixture.params, stage);
    for (const [i, { input, rows }] of fixture.examples.entries()) {
      const id = context + " #" + i;
      stage = id + " RowBinary header";
      const result = await client.exec({
        query: query.sql + "\nFORMAT RowBinaryWithNamesAndTypes",
        query_params: input,
      });
      // These bounded fixtures fit in memory. Check the actual wire header
      // even if no row reaches the public iterator.
      const bytes = Buffer.concat(await Array.fromAsync(result.stream));
      const header = compileRowBinaryWithNamesAndTypes(new Cursor(bytes));
      same(
        header.names.map((name, j) => [name, header.types[j]]),
        fixture.columns,
        stage,
      );
      stage = id + " Promise.run";
      same(await query.run(client, input), rows, stage);
      stage = id + " Promise.stream";
      same(await Array.fromAsync(query.stream(client, input)), rows, stage);
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* ClickHouse;
          stage = id + " Effect.query";
          same(yield* db.query(query, input), rows, stage);
          stage = id + " Effect.stream";
          same(yield* Stream.runCollect(db.stream(query, input)), rows, stage);
        }).pipe(Effect.provide(ClickHouse.layer(client))),
      );
    }
    for (const [i, input] of (fixture.invalid ?? []).entries()) {
      stage = context + " invalid #" + i + " Promise";
      const error = await query.run(client, input).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      if (!(error instanceof TypeError)) throw Error(stage);
      stage = context + " invalid #" + i + " Effect";
      const failure = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* ClickHouse;
          return yield* Effect.flip(db.query(query, input));
        }).pipe(Effect.provide(ClickHouse.layer(client))),
      );
      if (!(
        failure instanceof QueryError && failure.cause instanceof TypeError
      ))
        throw Error(stage);
    }
  }
} catch {
  throw Error(stage + " failed");
} finally {
  await client.close();
}
