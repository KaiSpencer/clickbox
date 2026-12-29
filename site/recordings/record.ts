// Records the README clips. Pass scene names to record only those.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { backfill } from "./scenes/backfill.ts";
import { rename } from "./scenes/rename.ts";
import { draw, type Frame } from "./stage.ts";
import { encode } from "./gif.ts";

const scenes: Record<string, () => Promise<Frame[]>> = { rename, backfill };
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
try {
  for (const name of names.length ? names : Object.keys(scenes)) {
    const scene = scenes[name];
    if (!scene) throw Error(`Unknown scene ${name}`);
    const frames = await scene();
    const record = async (theme: string) => {
      const page = await browser.newPage({
        viewport: { width: 820, height: 552 },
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
      const images = [];
      for (const { state, ms } of frames) {
        await draw(page, state);
        images.push({ png: await page.screenshot({ type: "png" }), ms });
      }
      await page.close();
      const gif = await encode(browser, images);
      const file = join(
        import.meta.dirname,
        `../../docs/assets/${name}-${theme}.gif`,
      );
      writeFileSync(file, gif);
      const seconds = frames.reduce((sum, { ms }) => sum + ms, 0) / 1000;
      console.log(
        `${file} ${frames.length} frames, ${seconds.toFixed(1)}s, ${Math.round(gif.length / 1024)} KB`,
      );
    };
    await Promise.all(["dark", "light"].map(record));
  }
} finally {
  await browser.close();
}
