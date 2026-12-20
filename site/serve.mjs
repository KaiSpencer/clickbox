import { build } from "esbuild";
import { sqlService } from "./sql-service.mjs";
import { createServer } from "node:http";
import { readFileSync, existsSync, createReadStream } from "node:fs";
import { mapper } from "./inference.mjs";
const host = "127.0.0.1:4174";
const bundle = await build({
  entryPoints: ["sql-editor.js"],
  bundle: true,
  write: false,
  minify: true,
});
const service = await sqlService();
const m = await mapper();
const pages = new Map([
  ["/", "dist/index.html"],
  ["/index.html", "dist/index.html"],
  ["/docs/", "dist/docs/index.html"],
  ["/docs/index.html", "dist/docs/index.html"],
]);
const server = createServer(async (req, res) => {
  if (req.headers.host !== host) return res.writeHead(403).end();
  if (
    req.method === "GET" &&
    /^\/(?:playground(?:\/(?:index\.html)?)?|engine\/[\w.-]+|worker\.js|parser\.wasm)$/.test(
      req.url,
    )
  ) {
    const path =
      "dist/hosted" +
      (req.url.startsWith("/playground") ? "/playground/index.html" : req.url);
    if (!existsSync(path)) return res.writeHead(404).end();
    res.writeHead(200, {
      "Content-Type": path.endsWith(".html")
        ? "text/html"
        : path.endsWith(".wasm")
          ? "application/wasm"
          : path.endsWith(".bin")
            ? "application/octet-stream"
            : "text/javascript",
    });
    return createReadStream(path).pipe(res);
  }
  if (req.url === "/favicon.svg")
    return res
      .writeHead(200, { "Content-Type": "image/svg+xml" })
      .end(readFileSync("dist/favicon.svg"));
  if (req.method === "GET" && req.url === "/sql-editor.js")
    return res
      .writeHead(200, { "Content-Type": "text/javascript" })
      .end(bundle.outputFiles[0].contents);
  if (req.method === "GET" && pages.has(req.url)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(
      readFileSync(pages.get(req.url), "utf8")
        .replace('data-live="false"', 'data-live="true"')
        .replace(
          '<body data-live="true">',
          '<body data-live="true"><script src="/sql-editor.js"></script>',
        ),
    );
  }
  if (
    !["/infer", "/sql"].includes(req.url) ||
    req.method !== "POST" ||
    req.headers.origin !== "http://" + host ||
    req.headers["content-type"] !== "application/json"
  )
    return res.writeHead(403).end();
  try {
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) {
      body += chunk;
      if (body.length > 8192) return res.writeHead(413).end();
    }
    const { sql, code, method, at } = JSON.parse(body);
    if (req.url === "/sql") {
      if (
        typeof sql !== "string" ||
        !["hover", "completion"].includes(method) ||
        !Number.isInteger(at) ||
        at < 0 ||
        at > sql.length
      )
        return res.writeHead(400).end();
      return res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(await service.query(sql, method, at)));
    }
    if (
      typeof sql !== "string" ||
      typeof code !== "string" ||
      !/^\s*select\b/i.test(sql) ||
      /\/\/\s*@/.test(code)
    )
      return res.end(
        JSON.stringify({
          error:
            "Use a SELECT query and TypeScript without compiler directives.",
        }),
      );
    const data = await m.infer(sql, code);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  } catch {
    res.writeHead(400).end();
  }
});
server.listen(4174, "127.0.0.1", () =>
  console.log("Clickbox demo at http://" + host),
);
process.on("SIGTERM", () => {
  service.close();
  m.close();
  server.close();
});
