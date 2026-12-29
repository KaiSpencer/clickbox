// Records the README clips. Pass scene names to record only those.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { backfill } from "./scenes/backfill.ts";
import { rename } from "./scenes/rename.ts";
import { draw, drawShot, type Frame } from "./stage.ts";
import { editorSize, vscode } from "./vscode.ts";
import { encode } from "./gif.ts";

const scenes: Record<string, () => Promise<Frame[]>> = { rename, backfill };
const themes = ["dark", "light"];
const names = process.argv.slice(2);
const font = (family: string, file: string, weight: string) =>
  `@font-face{font-family:${family};font-weight:${weight};src:url(data:font/woff2;base64,${readFileSync(
    new URL(import.meta.resolve(file)),
    "base64",
  )})}`;
const fonts =
  font(
    "Plex",
    "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2",
    "400",
  ) +
  font(
    "Inter",
    "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    "100 900",
  );

const browser = await chromium.launch();
const assets = join(import.meta.dirname, "../../docs/assets");

async function openStage(theme: string, height: number) {
  const page = await browser.newPage({
    viewport: { width: 820, height },
    deviceScaleFactor: 2,
  });
  await page.setContent(
    readFileSync(join(import.meta.dirname, "stage.html"), "utf8"),
  );
  await page.addStyleTag({ content: fonts });
  await page.evaluate(async (theme) => {
    document.documentElement.className = theme;
    await Promise.all([...document.fonts].map((font) => font.load()));
  }, theme);
  return page;
}
async function save(
  name: string,
  theme: string,
  images: { png: Buffer; ms: number }[],
) {
  const gif = await encode(browser, images);
  const file = join(assets, `${name}-${theme}.gif`);
  writeFileSync(file, gif);
  const seconds = images.reduce((sum, { ms }) => sum + ms, 0) / 1000;
  console.log(
    `${file} ${images.length} frames, ${seconds.toFixed(1)}s, ${Math.round(gif.length / 1024)} KB`,
  );
}
async function recordScene(name: string, scene: () => Promise<Frame[]>) {
  const frames = await scene();
  await Promise.all(
    themes.map(async (theme) => {
      const page = await openStage(theme, 552);
      const images = [];
      for (const { state, ms } of frames) {
        await draw(page, state);
        images.push({ png: await page.screenshot({ type: "png" }), ms });
      }
      await page.close();
      await save(name, theme, images);
    }),
  );
}
async function recordEditor() {
  // One at a time, because a hover needs the window's focus.
  for (const theme of themes) {
    const shots = await vscode(theme);
    const page = await openStage(theme, 48 + editorSize.height);
    const images = [];
    for (const { ms, ...shot } of shots) {
      await drawShot(page, shot);
      images.push({ png: await page.screenshot({ type: "png" }), ms });
    }
    await page.close();
    await save("vscode", theme, images);
  }
}

try {
  for (const name of names.length ? names : [...Object.keys(scenes), "vscode"])
    if (name === "vscode") await recordEditor();
    else if (scenes[name]) await recordScene(name, scenes[name]);
    else throw Error(`Unknown scene ${name}`);
} finally {
  await browser.close();
}
