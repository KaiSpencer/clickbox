import { readFileSync } from "node:fs";
export const examples: [string, string, string, string][] = [
  ["get_events", "getEvents", "workspaceId: 42n", "id: bigint; name: string"],
  [
    "observability/slow-traces",
    "slowTraces",
    'environment: "prod", thresholdMs: 450',
    "trace_id: string; slowest_ms: number",
  ],
  [
    "observability/latency-percentiles",
    "percentiles",
    'environment: "prod"',
    "service: string; latency_ms: number[]",
  ],
];
export const samples = examples.map(([path, name, args]) => {
  const file = path.split("/").pop() + ".sql";
  return [
    {
      lang: "sql",
      text: readFileSync("../e2e/queries/" + path + ".sql", "utf8").trim(),
    },
    {
      lang: "ts",
      text: `import ${name} from "./${file}";

const rows = await ${name}.run(client, { ${args} });`,
    },
    {
      lang: "ts",
      text: `import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import ${name} from "./${file}";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(${name}, { ${args} });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);`,
    },
  ] as const;
});
