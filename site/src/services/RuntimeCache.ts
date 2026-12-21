import { binary, parserBinary } from "virtual:clickbox-inputs";

export const runtimeFiles = ["/engine/" + binary, "/engine/" + parserBinary];
const cacheName = "clickbox-playground-v1";

// A hard refresh bypasses the HTTP cache. Keep only versioned, read-only
// binaries here. The worker always creates a new database from the seed.
async function storage() {
  try {
    return await caches.open(cacheName);
  } catch {
    return null;
  }
}

async function save(cache: Cache, url: string, response: Response) {
  try {
    await cache.put(url, response);
    for (const key of await cache.keys()) {
      if (!runtimeFiles.includes(new URL(key.url).pathname))
        await cache.delete(key);
    }
  } catch {
    // Storage may be disabled or full. The live response is still usable.
  }
}

export async function runtimeFile(url: string, preload = false) {
  const cache = await storage();
  const hit = await cache?.match(url).catch(() => null);
  if (hit) return hit;
  const response = await fetch(url, {
    cache: "force-cache",
    priority: preload ? "low" : "auto",
  });
  if (
    !response.ok ||
    response.headers.get("content-type")?.includes("text/html")
  )
    throw Error("Could not load the sample database. Reload to try again.");
  if (preload) {
    if (cache) await save(cache, url, response);
    else await response.arrayBuffer();
    return;
  }
  if (cache) void save(cache, url, response.clone());
  return response;
}

export async function discardRuntimeFile(url: string) {
  const cache = await storage();
  await cache?.delete(url).catch(() => {});
}
