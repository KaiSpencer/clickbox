import { sqlService } from "./sql-service.mjs";
import { readFileSync } from "node:fs";
import { mapper } from "./inference.mjs";
export async function examples() {
  const base = readFileSync("../e2e/queries/get_events.sql", "utf8").trim();
  const alias = base.replace("name", "name AS label");
  const string = base.replace(
    "workspace_id = {workspaceId:UInt64}",
    "name = {eventName:String}",
  );
  const app = `import getEvents from "./get_events.sql";

const rows = await getEvents.run(client, {
  workspaceId: 42n
});
rows.map(row => row.name);`;
  const frames = [
    ["Typed query hints", base, app],
    ["Column naming errors", alias, app],
    ["Wrong input value", string, app.replace("workspaceId", "eventName")],
  ];
  const m = await mapper();
  const service = await sqlService();
  try {
    const result = [];
    for (const [caption, sql, code] of frames) {
      const data = await m.infer(sql, code);
      if (data.error) throw Error(data.error);
      result.push({
        caption,
        sql,
        code,
        data,
        sqlNodes: await service.query(sql, "hover"),
      });
    }
    const effectCode = `import getEvents from "./get_events.sql";
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(getEvents, { workspaceId: 42n });
});`;
    const promiseCode = `import getEvents from "./get_events.sql";
import type { ClickHouseClient } from "@clickhouse/client";

export async function loadEvents(client: ClickHouseClient) {
  const rows = await getEvents.run(client, {
    workspaceId: 42n
  });
  return rows;
}`;
    async function clientExample(code) {
      const data = await m.infer(base, code, { workspace: true });
      if (data.error) throw Error(data.error);
      return { code, data };
    }
    return {
      frames: result,
      clients: {
        effect: await clientExample(effectCode),
        promise: await clientExample(promiseCode),
      },
    };
  } finally {
    m.close();
    service.close();
  }
}
