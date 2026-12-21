import { Effect } from "effect";

type Editor = { resume(): void; pause(): void };
const pages = new WeakMap<
  HTMLElement,
  { active: boolean; editors: Set<Editor> }
>();

// Keep CodeMirror's immutable state and undo history across page visits,
// but only attach its DOM observers while the page is mounted.
export function editorScope(root: HTMLElement) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const page = pages.get(root) ?? {
        active: false,
        editors: new Set<Editor>(),
      };
      pages.set(root, page);
      page.active = true;
      for (const editor of page.editors) editor.resume();
      return page;
    }),
    (page) =>
      Effect.sync(() => {
        page.active = false;
        for (const editor of page.editors) editor.pause();
      }),
  );
}
export function registerEditor(parent: HTMLElement, editor: Editor) {
  const root = parent.closest<HTMLElement>("#home,#sandbox");
  const page = root ? pages.get(root) : undefined;
  page?.editors.add(editor);
  if (!page || page.active) editor.resume();
  return () => {
    page?.editors.delete(editor);
    editor.pause();
  };
}
