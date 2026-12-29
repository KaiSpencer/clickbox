import { readFileSync } from "node:fs";
import type { Browser } from "playwright";

type Encoder = typeof import("gifenc");

// Encodes in the browser, which can already decode the screenshots. Pixels that
// did not change are transparent, so a typed character costs very little.
export async function encode(
  browser: Browser,
  images: { png: Buffer; ms: number }[],
) {
  const page = await browser.newPage();
  try {
    const source = readFileSync(
      new URL("dist/gifenc.esm.js", import.meta.resolve("gifenc/package.json")),
      "utf8",
    );
    await page.exposeFunction("frame", (i: number) =>
      images[i]!.png.toString("base64"),
    );
    const gif = await page.evaluate(
      async ({ source, times }) => {
        const { GIFEncoder, quantize }: Encoder = await import(
          URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
        );
        const { frame } = globalThis as unknown as {
          frame(i: number): Promise<string>;
        };
        async function pixels(i: number) {
          const data = Uint8Array.fromBase64(await frame(i));
          const bitmap = await createImageBitmap(new Blob([data]));
          const context = new OffscreenCanvas(
            bitmap.width,
            bitmap.height,
          ).getContext("2d")!;
          context.drawImage(bitmap, 0, 0);
          return context.getImageData(0, 0, bitmap.width, bitmap.height);
        }
        // One palette for the whole clip stops colours shifting between frames.
        const colours = new Map<number, number>();
        // Count a pixel only when it changes, as most of them never do.
        let previous: Uint32Array | undefined;
        for (const i of times.keys()) {
          const { data } = await pixels(i);
          const current = new Uint32Array(data.buffer);
          for (let p = 0; p < current.length; p++) {
            const c = current[p]!;
            if (previous?.[p] !== c) colours.set(c, (colours.get(c) ?? 0) + 1);
          }
          previous = current;
        }
        const sample = Uint32Array.from(
          [...colours].flatMap(([c, n]) =>
            Array<number>(Math.ceil(Math.sqrt(n))).fill(c),
          ),
        );
        const rgb = (c: number): [number, number, number] => [
          c & 255,
          (c >> 8) & 255,
          (c >> 16) & 255,
        ];
        // Large flat areas keep their exact colour.
        const flat = [...colours]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([c]) => rgb(c));
        const palette = [
          ...flat,
          ...quantize(new Uint8Array(sample.buffer), 255 - flat.length),
        ];
        const nearest = new Map<number, number>();
        for (const c of colours.keys()) {
          const [r, g, b] = rgb(c);
          const distances = palette.map(
            (p) => (p[0]! - r) ** 2 + (p[1]! - g) ** 2 + (p[2]! - b) ** 2,
          );
          nearest.set(c, distances.indexOf(Math.min(...distances)));
        }
        const clear = palette.push([0, 0, 0]) - 1;
        const encoder = GIFEncoder();
        let last: Uint32Array | undefined;
        for (const [i, delay] of times.entries()) {
          const { data, width, height } = await pixels(i);
          const current = new Uint32Array(data.buffer);
          const index = new Uint8Array(current.length).fill(clear);
          for (let p = 0; p < index.length; p++)
            if (last?.[p] !== current[p]) index[p] = nearest.get(current[p]!)!;
          encoder.writeFrame(index, width, height, {
            ...(last ? {} : { palette }),
            delay,
            dispose: 1,
            transparent: Boolean(last),
            transparentIndex: clear,
          });
          last = current;
        }
        encoder.finish();
        return encoder.bytes().toBase64();
      },
      { source, times: images.map(({ ms }) => ms) },
    );
    return Buffer.from(gif, "base64");
  } finally {
    await page.close();
  }
}
