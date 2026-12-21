import { runtimeAssets } from "./src/build/assets.ts";
import { resolve } from "node:path";
import { defineConfig } from "vite";
export default defineConfig({
  root: resolve("dist/pages"),
  publicDir: resolve("dist/public"),
  appType: "mpa",
  define: { __SITE_ANALYTICS__: process.env.VERCEL_ENV === "production" },
  plugins: [
    {
      name: "clickbox-static-paths",
      // Match the directory indexes served by Vercel for Effect UI's
      // slashless route URLs. Otherwise /playground resolves to playground.js.
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url)
            req.url = req.url.replace(
              /^\/(docs|playground)(?=\?|$)/,
              "/$1/index.html",
            );
          next();
        });
      },
    },
    {
      name: "clickbox-runtime-assets",
      resolveId(id) {
        if (id === "virtual:clickbox-inputs") return "\0" + id;
      },
      load(id) {
        if (id === "\0virtual:clickbox-inputs")
          return (
            "export const {binary,parserBinary}=" +
            JSON.stringify(runtimeAssets)
          );
      },
    },
  ],
  server: { port: 4174, host: "127.0.0.1", fs: { allow: [resolve("..")] } },
  build: {
    outDir: resolve("dist/hosted"),
    emptyOutDir: true,
    license: { fileName: "client-licenses.md" },
    rolldownOptions: {
      input: ["", "docs/", "playground/"].map((path) =>
        resolve("dist/pages", path + "index.html"),
      ),
    },
  },
});
