import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  watch,
  existsSync,
  statSync,
  type FSWatcher,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

// tsrs 7.1 matches watchedFiles by exact path. Translate directory membership
// events to a watched file, including creation of a previously missing root.
const subscriptions = new Map<
  string,
  { roots: string; marker: string; close: () => void }
>();
export function unsubscribe(key: string) {
  subscriptions.get(key)?.close();
  subscriptions.delete(key);
}
export function subscribe(key: string, roots: string[]) {
  const identity = JSON.stringify(
    roots.map((root) => [root, statSync(root, { throwIfNoEntry: false })?.ino]),
  );
  const existing = subscriptions.get(key);
  if (existing?.roots === identity) return existing.marker;
  unsubscribe(key);
  const dir = mkdtempSync(join(tmpdir(), "clickbox-watch-"));
  const marker = join(dir, "membership");
  const watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | undefined;
  let version = 0;
  subscriptions.set(key, {
    roots: identity,
    marker,
    close: () => {
      clearTimeout(timer);
      for (const w of watchers) w.close();
      rmSync(dir, { recursive: true, force: true });
    },
  });
  function changed() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        writeFileSync(marker, String(++version));
      } catch {
        unsubscribe(key);
      }
    }, 60);
  }
  try {
    writeFileSync(marker, "0");
    for (const root of roots) {
      let parent = dirname(root),
        child = root;
      while (!existsSync(parent) && parent !== dirname(parent)) {
        child = parent;
        parent = dirname(parent);
      }
      watchers.push(
        watch(parent, { persistent: false }, (_, name) => {
          if (!name || name === basename(child)) {
            const current = subscriptions.get(key);
            if (current) current.roots = "";
            changed();
          }
        }).on("error", changed),
      );
      if (existsSync(root))
        watchers.push(
          watch(root, { recursive: true, persistent: false }, (event) => {
            if (event === "rename") changed();
          }).on("error", changed),
        );
    }
    return marker;
  } catch (error) {
    unsubscribe(key);
    throw error;
  }
}
process.on("exit", () => {
  for (const key of subscriptions.keys()) unsubscribe(key);
});
