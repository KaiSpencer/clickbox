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
    if (sql.includes("countIf")) return row({ marked: 1, tables: 1 });
    if (sql.includes("clickbox_dev.project")) return row(marker);
    if (sql.includes("FROM clickbox_dev.applied")) return row(history.at(-1));
    if (sql.startsWith("SELECT")) return row({ name: "it" });
    writes.push(sql.trim().split(" ").slice(0, 2).join(" "));
    if (sql.startsWith("INSERT")) history.push(JSON.parse(body));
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
  /** Whether anyone may read this directory. */
  readable: (path: string, yes: boolean) => chmodSync(path, yes ? 0o755 : 0),
  pipe: (path: string) => void execFileSync("mkfifo", [path]),
};
