import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { expect, test } from "vitest";

test("migration status continues after a version warning and keeps JSON clean", async () => {
  let version = "25.1.1.1";
  let probes = 0;
  const server = createServer(async (request, response) => {
    const sql = await text(request);
    if (sql.startsWith("SELECT version()")) {
      probes++;
      if (!version) response.writeHead(403);
      response.end(JSON.stringify({ version }) + "\n");
    } else if (sql.startsWith("EXISTS TABLE")) response.end('{"result":0}\n');
    else response.end();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    for (const value of ["25.1.1.1", "99.1.1.1-cloud", "custom", ""]) {
      version = value;
      probes = 0;
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath,
        [
          "packages/cli/dist/index.js",
          "migrate",
          "status",
          "e2e/migrations",
          "--json",
        ],
        {
          env: {
            ...process.env,
            CLICKBOX_URL: "http://127.0.0.1:" + address.port,
          },
        },
      );
      expect(JSON.parse(stdout)).toBeDefined();
      expect(stderr).toContain("Continuing");
      expect(probes).toBe(1);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
