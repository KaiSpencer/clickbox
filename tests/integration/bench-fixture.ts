import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { capture } from "./process.ts";

export const history = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-bench-" });
  const git = Effect.fn(function* (...args: string[]) {
    const result = yield* capture(
      "git",
      [
        "-c",
        "user.name=Clickbox",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      root,
    );
    if (result.status !== 0) throw Error(result.stderr);
    return result.stdout.trim();
  });
  const write = (path: string, sql: string) =>
    fs.writeFileString(join(root, path), sql);
  const commit = Effect.fn(function* (name: string) {
    yield* git("add", ".");
    yield* git("commit", "-qm", name);
    return yield* git("rev-parse", "HEAD");
  });
  yield* git("init", "-q", "-b", "main");
  yield* fs.makeDirectory(join(root, "schema"));
  const table =
    "CREATE TABLE events (id UInt64, tenant UInt64) ENGINE=MergeTree ORDER BY ";
  yield* write("schema/events.sql", table + "(tenant,id)");
  yield* write(
    "tenant.sql",
    "SELECT sum(id) AS total FROM events WHERE tenant = {key:UInt64}",
  );
  yield* write("lookup.sql", "SELECT sum(tenant) FROM events WHERE id = 1000");
  yield* write("result.sql", "SELECT sum(id) AS value FROM events");
  yield* write("constant.sql", "SELECT toUInt64(42) AS value");
  yield* write(
    "clickbox.config.ts",
    'throw Error("Must not execute historical config")',
  );
  yield* write("ordering.sql", "SELECT number FROM numbers(3) ORDER BY number");
  yield* write(
    "rollup.sql",
    "SELECT tenant, sum(id) AS total FROM events GROUP BY tenant",
  );
  const base = yield* commit("Index tenants");
  yield* write("schema/events.sql", table + "(id,tenant)");
  yield* write("result.sql", "SELECT sum(id) + 1 AS value FROM events");
  yield* write("new.sql", "SELECT count() FROM events");
  yield* write(
    "ordering.sql",
    "SELECT number FROM numbers(3) ORDER BY number DESC",
  );
  yield* write(
    "schema/rollup.sql",
    `CREATE MATERIALIZED VIEW totals
    ENGINE = SummingMergeTree ORDER BY tenant AS
    SELECT tenant, sum(id) AS total FROM events GROUP BY tenant`,
  );
  yield* write(
    "rollup.sql",
    "SELECT tenant, sum(total) AS total FROM totals GROUP BY tenant",
  );
  const head = yield* commit("Index IDs and change the aggregate");
  // The workload is deliberately uncommitted. Reading either SQL file
  // from disk instead of the requested revision must break the test.
  yield* write("result.sql", "INVALID QUERY");
  yield* write("schema/events.sql", "INVALID SCHEMA");
  yield* write(
    "clickbox.config.ts",
    "export default { benchmarks: { iterations: 4, warmup: 1 } }",
  );
  yield* fs.makeDirectory(join(root, "benchmarks"));
  yield* write(
    "benchmarks/events.sql",
    "SELECT number, number % 128 FROM numbers({offset:UInt64}, {size:UInt64})",
  );
  yield* write(
    "benchmarks/example.bench.ts",
    `
 import tenant from "../tenant.sql"
 import lookup from "../lookup.sql"
 import result from "../result.sql"
 import constant from "../constant.sql"
 import ordering from "../ordering.sql"
 import rollup from "../rollup.sql"
 import added from "../new.sql"
 export default [
 {table:"events",source:"events.sql",rows:500000},
 {name:"Tenant",query:tenant,params:{key:1n}},
 {name:"Lookup",query:lookup,params:{}},
 {name:"Changed",query:result,params:{}},
 {name:"Control",query:constant,params:{}},
 {name:"Added",query:added,params:{}},
 {name:"Rollup",query:rollup,params:{}},
 {name:"Ordered",query:ordering,params:{},ordered:true},
 {name:"Unordered",query:ordering,params:{}},
 {name:"Ignored",query:result,params:{},results:"ignore"}
 ]`,
  );
  return { root, base, head, write, commit };
});
