import { plugin } from "@effect/ui/html/HtmlServerVite";
import { markdown } from "@effect/ui/html/MarkdownVite";
import { runtimeAssets } from "./src/build/assets.ts";
import { resolve } from "node:path";
import { defineConfig } from "vite";
export default defineConfig({
  publicDir: resolve("dist/public"),

  define: { __SITE_ANALYTICS__: process.env.VERCEL_ENV === "production" },
  plugins: [
    plugin({ entry: "/src/build/pages.ts" }),
    {
      name: "clickbox-doc-markers",
      enforce: "pre",
      transform(source, id) {
        if (id.endsWith("/docs/getting-started.md"))
          return source.replace(/^<!-- \/?server-range -->$/gm, "");
      },
    },
    markdown(),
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
  },
});
