import { build } from "esbuild";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const { metafile } = await build({
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.cjs",
  bundle: true,
  minify: true,
  platform: "node",
  external: ["vscode"],
  metafile: true,
});

// The bundled libraries require their licences to ship with the extension.
const folders = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const match = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/);
  if (match) folders.add(match[0]);
  else if (!input.startsWith("src/"))
    throw Error("Unexpected bundle input: " + input);
}
const notices = [];
for (const folder of folders) {
  const meta = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
  const files = (await readdir(folder)).filter((f) =>
    /^(licen[sc]e|notice|third-?party-?notices?)(\..*)?$/i.test(f),
  );
  if (!files.length) throw Error("Missing third-party notice: " + meta.name);
  notices.push(meta.name + "@" + meta.version + " " + meta.license);
  for (const file of files)
    notices.push(await readFile(join(folder, file), "utf8"));
}
await writeFile("dist/THIRD-PARTY.txt", notices.join("\n"));
