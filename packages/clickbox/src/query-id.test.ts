import { Readable } from "node:stream";
import { expect, test } from "vitest";
import type { ClickHouseClient } from "@clickhouse/client";
import { command, describe, expectResult, insert, query } from "./index.ts";

const sourceHash = "0123456789abcdef";
const tagged =
  /^clickbox-0123456789abcdef-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Records each request, and answers a query with no rows of one UInt8 column.
function fixture() {
  const requests: { query: string; query_id?: string }[] = [];
  const client = {
    async command(request: { query: string }) {
      requests.push(request);
    },
    async exec(request: { query: string; values?: Readable }) {
      requests.push(request);
      if (request.values) await Array.fromAsync(request.values);
      const result = request.values ? [] : [Buffer.from("\x01\x01n\x05UInt8")];
      return { stream: Readable.from(result) };
    },
    async query(request: { query: string }) {
      requests.push(request);
      const columns = [{ name: "n", type: "UInt8", default_type: "" }];
      return { json: async () => columns };
    },
  } as unknown as ClickHouseClient;
  return { client, requests };
}
const ids = (requests: { query_id?: string }[]) =>
  requests.map((request) => request.query_id);

test("sends a new tagged query ID with every call of one imported query", async () => {
  const { client, requests } = fixture();
  const q = query({ compiled: "SELECT 1 AS n", sourceHash }, {});
  await Promise.all(Array.from({ length: 20 }, () => q.run(client, {})));
  await q.run(client, {});
  await Array.fromAsync(q.stream(client, {}));
  const sent = ids(requests);
  expect(sent).toHaveLength(22);
  for (const id of sent) expect(id).toMatch(tagged);
  expect(new Set(sent).size).toBe(sent.length);
});
test("tags commands, and only the write of a bulk insert", async () => {
  const { client, requests } = fixture();
  const write = command(
    { compiled: "INSERT INTO t (n) SELECT {n:UInt8}", sourceHash },
    { n: "UInt8" },
  );
  await write.execute(client, { n: 1 });
  await write.execute(client, { n: 1 });
  const batch = insert("t", ["n"], { sourceHash });
  await batch.insert(client, [{ n: 1 }]);
  await batch.insert(client, [{ n: 1 }]);
  const [first, second, prepare, ...writes] = ids(requests);
  expect(prepare).toBeUndefined();
  expect(writes).toHaveLength(2);
  const sent = [first, second, ...writes];
  for (const id of sent) expect(id).toMatch(tagged);
  expect(new Set(sent).size).toBe(4);
});
test("keeps the tag when a result contract is attached", async () => {
  const { client, requests } = fixture();
  const q = query({ compiled: "SELECT 1 AS n", sourceHash }, {});
  await expectResult(q, { n: "UInt8" }).run(client, {});
  expect(requests[0]?.query_id).toMatch(tagged);
});
test("never sends a source that is not a file hash", async () => {
  const { client, requests } = fixture();
  for (const sourceHash of ["/private/customers.sql", "", "0123456789ABCDEF"])
    await query({ compiled: "SELECT 1 AS n", sourceHash }, {}).run(client, {});
  // A caller's own statement object may carry unrelated fields.
  const statement = { compiled: "SELECT 1 AS n", source: "1234567890123456" };
  await query(statement, {}).run(client, {});
  expect(requests).toHaveLength(4);
  for (const request of requests)
    expect(request).not.toHaveProperty("query_id");
});
test("leaves the query ID to the client without a source", async () => {
  const { client, requests } = fixture();
  await query("SELECT 1 AS n", {}).run(client, {});
  // The shape that an older clickbox-cli generates.
  await query({ compiled: "SELECT 1 AS n" }, {}).run(client, {});
  await command("INSERT INTO t (n) SELECT 1", {}).execute(client, {});
  await insert("t", ["n"]).insert(client, [{ n: 1 }]);
  await describe(client, query({ compiled: "SELECT 1 AS n", sourceHash }, {}));
  expect(requests).toHaveLength(6);
  for (const request of requests)
    expect(request).not.toHaveProperty("query_id");
});
