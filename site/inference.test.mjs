import { sqlService } from "./sql-service.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { examples } from "./demos.mjs";
import { mapper } from "./inference.mjs";
test("query timeline shows type hints, column errors and invalid inputs", async () => {
  const {
    frames,
    clients: { effect: effectExample, promise },
  } = await examples();
  assert.equal(effectExample.data.row, promise.data.row);
  const load = promise.data.nodes.find(
    (n) => promise.code.slice(n.start, n.start + n.length) === "loadEvents",
  );
  assert.match(load.text, /Promise<Row\[\]>/);
  const program = effectExample.data.nodes.find(
    (n) => effectExample.code.slice(n.start, n.start + n.length) === "program",
  );
  assert.match(program.text, /Effect.Effect<Row\[\], QueryError, ClickHouse>/);
  const errors = frames.map(
    (f) => f.data.nodes.find((n) => n.type === "error")?.text,
  );
  assert.equal(errors.length, 3);
  assert.equal(errors[0], undefined);
  assert.match(errors[1], /Property 'name'/);
  assert.match(errors[2], /bigint.*string/);
  assert.ok(frames.every((f) => f.data.nodes.some((n) => n.type === "hover")));
});
test("edited SQL changes row types and Twoslash diagnostics", async () => {
  const m = await mapper();
  try {
    const sql = "SELECT workspace_id AS tenant FROM events";
    const code =
      'import getEvents from "./get_events.sql";\nconst rows=await getEvents.run(client, {});\nrows.map(r=>r.name);';
    assert.match(
      (await m.infer(sql, code)).nodes.find((n) => n.type === "error").text,
      /name/,
    );
    const result = await m.infer(sql, code.replace("r.name", "r.tenant"));
    assert.match(result.row, /tenant.*bigint/);
    assert.ok(!result.nodes.some((n) => n.type === "error"));
    assert.match(
      (await m.infer("SELECT missing FROM events", code)).error,
      /analysis failed/,
    );
  } finally {
    m.close();
  }
});
test("SQL hovers and completions track edits to the demo query", async () => {
  const service = await sqlService();
  try {
    const sql = "SELECT name FROM events";
    const [row] = await service.query(sql, "hover", 0);
    assert.match(row.text, /name: string/);
    const [column] = await service.query(sql, "hover", 7);
    assert.match(column.text, /events.name · String → string/);
    const items = await service.query("SELECT wo FROM events", "completion", 9);
    const item = items.find((item) => item.label === "workspace_id");
    assert.deepEqual([item.from, item.to, item.apply], [7, 9, "workspace_id"]);
    const param = "SELECT id FROM events WHERE workspace_id = {";
    const [binding] = await service.query(param, "completion", param.length);
    assert.equal(binding.apply, "workspaceId:UInt64}");
  } finally {
    service.close();
  }
});
