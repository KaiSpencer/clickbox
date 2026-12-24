import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { Effect } from "effect";

/**
 * Answers like a server that `clickbox dev` prepared for this project.
 * `onAlter` decides what happens to an ALTER.
 */
export const devServer = Effect.fn(function* (
  project: string,
  statements: readonly { path: string; sql: string }[],
  onAlter: (drop: () => void, answer: () => void) => void,
) {
  const history: { position: number; phase: string; statements: string }[] = [
    { position: 2, phase: "applied", statements: JSON.stringify(statements) },
  ];
  const reads: { count: number; on?: (count: number) => void } = { count: 0 };
  const writes: string[] = [];
  const loads: string[] = [];
  const columns: { table: string; name: string; type: string }[] = [];
  const parts: ({ part: string } & (typeof columns)[number])[] = [];
  const live = {
    engine: "MergeTree",
    sql: "CREATE TABLE dev.events (`id` UInt64) ENGINE = MergeTree ORDER BY id",
  };
  const objects: { name: string; engine: string; uuid: string }[] = [];
  let failing: string | undefined;
  const marker = { id: "ours", project };
  const server = createServer(async (request, response) => {
    const body = await text(request);
    const url = new URL(request.url!, "http://a");
    const sql = (url.searchParams.get("query") ?? "") + body;
    if (sql.startsWith("SELECT")) {
      reads.count++;
      reads.on?.(reads.count);
    }
    const row = (value: unknown) => response.end(JSON.stringify(value) + "\n");
    if (sql.includes("toString(count())")) return row({ rows: "3" });
    if (sql.includes("countIf")) return row({ marked: 1, tables: 1 });
    if (sql.includes("clickbox_dev.project")) return row(marker);
    if (sql.includes("FROM clickbox_dev.applied")) return row(history.at(-1));
    if (sql.startsWith("CHECK GRANT")) return row({ result: 1 });
    if (sql.startsWith("EXISTS TABLE"))
      return row({ result: Number(objects.some((o) => sql.endsWith(o.name))) });
    if (sql.includes("toString(uuid) AS uuid")) {
      const named = ["name", "target"].map((p) =>
        url.searchParams.get("param_" + p),
      );
      return response.end(
        objects
          .filter((o) => named.includes(o.name) || sql.includes(`'${o.name}'`))
          .map((o) => JSON.stringify(o) + "\n")
          .join(""),
      );
    }
    // A column can be added, because nothing is left of an earlier one.
    if (sql.startsWith("SELECT engine"))
      return row({ engine: "MergeTree", empty: 1 });
    if (sql.startsWith("SELECT name, engine, "))
      return row({ name: "events", ...live });
    if (sql.includes("system.parts_columns"))
      return row({ files: 0, visible: 1, total: 1, running: 0 });
    if (sql.includes("getSetting('alter_sync')")) return row({ value: "1" });
    const part = /^SELECT '(index|projection)' AS part/.exec(sql)?.[1];
    if (part)
      return response.end(
        parts
          .filter((p) => p.part === part)
          .map((p) => JSON.stringify(p) + "\n")
          .join(""),
      );
    if (sql.includes("system.columns"))
      return response.end(
        columns.map((c) => JSON.stringify(c) + "\n").join(""),
      );
    if (sql.startsWith("SELECT")) return row({ name: "it" });
    // As ClickHouse does, unless the statement has IF NOT EXISTS.
    const refuse = (code: string) => {
      response.statusCode = 500;
      response.end(`Code: 1. DB::Exception: It already exists. (${code})`);
    };
    const [, made] =
      /^CREATE (?:TABLE|MATERIALIZED VIEW) (?!IF )(\w+)/.exec(sql) ?? [];
    if (made && objects.some((o) => o.name === made))
      return refuse("TABLE_ALREADY_EXISTS");
    if (made && !sql.startsWith("CREATE TABLE clickbox_dev"))
      objects.push({ name: made, engine: "Made", uuid: "u" + writes.length });
    const actions = sql.startsWith("ALTER") ? sql : "";
    for (const [, kind, name] of actions.matchAll(
      /DROP (INDEX|PROJECTION) (\w+)/gi,
    )) {
      const at = parts.findIndex(
        (p) => p.part === kind!.toLowerCase() && p.name === name,
      );
      if (at >= 0) parts.splice(at, 1);
    }
    for (const [, kind, name] of actions.matchAll(
      /ADD (COLUMN|INDEX|PROJECTION) (?!IF )(\w+)/g,
    )) {
      if (kind === "COLUMN" && columns.some((c) => c.name === name))
        return refuse("DUPLICATE_COLUMN");
      if (parts.some((p) => p.part === kind!.toLowerCase() && p.name === name))
        return refuse(
          kind === "INDEX" ? "ILLEGAL_COLUMN" : "ILLEGAL_PROJECTION",
        );
    }
    if (sql.startsWith("DROP DATABASE")) objects.length = 0;
    writes.push(sql.trim().split(" ").slice(0, 2).join(" "));
    const [, change, view] =
      /^(CREATE|DROP)(?: OR REPLACE)? VIEW (?:IF (?:NOT )?EXISTS )?(\w+)/.exec(
        sql,
      ) ?? [];
    if (view) {
      const at = objects.findIndex((o) => o.name === view);
      if (at >= 0) objects.splice(at, 1);
      if (change === "CREATE")
        objects.push({ name: view, engine: "View", uuid: "u" + writes.length });
    }
    if (sql.startsWith("INSERT INTO clickbox_dev"))
      history.push(JSON.parse(body));
    else if (sql.startsWith("INSERT")) {
      const batch = ["offset", "size"].map((name) =>
        url.searchParams.get("param_" + name),
      );
      loads.push([sql.trim(), ...batch].filter(Boolean).join(" "));
      if (failing && sql.includes("INTO " + failing)) {
        response.statusCode = 500;
        return response.end("Code: 27. DB::Exception: No. (CANNOT_PARSE)");
      }
    }
    if (sql.startsWith("ALTER"))
      onAlter(
        () => request.socket.destroy(),
        () => response.end(),
      );
    else response.end();
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.close();
      server.closeAllConnections();
    }),
  );
  server.listen(0, "127.0.0.1");
  yield* Effect.tryPromise(() => once(server, "listening"));
  const { port } = server.address() as AddressInfo;
  return {
    writes,
    history,
    /** Every INSERT of the application's rows. */
    loads,
    /** What the database has, for a check of new names. */
    columns,
    /** The same for indexes and projections. */
    parts,
    /** The engine and the definition that the table `events` has by now. */
    live,
    /** What has the name of an ordinary view. */
    objects,
    /** From now on an INSERT into this table fails. */
    fail: (table: string) => void (failing = table),
    /** `on` runs before the answer to each SELECT, with its number. */
    reads,
    /** From now on this is another project's server on the same port. */
    replace: () => void (marker.id = "theirs"),
    server: {
      id: "",
      port: String(port),
      password: "",
      url: new URL("http://default@127.0.0.1:" + port),
      marker: { id: "ours", project },
    },
  };
});

/** Change a file at once, from inside a callback. */
export const files = {
  write: (path: string, text: string) => writeFileSync(path, text),
  remove: (path: string) => rmSync(path),
  mode: (path: string, mode: number) => chmodSync(path, mode),
  pipe: (path: string) => void execFileSync("mkfifo", [path]),
};
