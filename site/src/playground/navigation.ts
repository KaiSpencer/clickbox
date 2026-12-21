import type { Router } from "@effect/ui";
import { HtmlHydrate } from "@effect/ui/html";
import { Effect } from "effect";
import { Chapters, chapters, Message, type Demo } from "./Chapters.ts";

export function route(url: URL) {
  const requested = url.searchParams.get("demo");
  // Older links use ?demo=impact for the migrations chapter.
  const chapter = chapters.find(
    (c) => c.demo === (requested === "impact" ? "migrations" : requested),
  );
  return {
    demo: chapter?.demo ?? "queries",
    invalid: !chapter && requested !== null,
  };
}
export const navigation = (
  element: (id: string) => HTMLElement,
  measure: (demo: Demo) => void,
  router: Router.Router,
) =>
  Effect.gen(function* () {
    function show(demo: Demo) {
      for (const chapter of chapters)
        element(chapter.view).hidden = chapter.demo !== demo;
      measure(demo);
    }
    const root = yield* HtmlHydrate.hydrateEffect(
      Chapters,
      {},
      element("chapters"),
      JSON.parse(element("chapters-state").textContent!),
      {
        onEmit: ({ demo }) => {
          // Keep the visible panel in the same commit as the selected tab.
          show(demo);
          Effect.runSync(
            router.patchSearch(
              router.location().route,
              { demo },
              { history: "push" },
            ),
          );
        },
      },
    );
    yield* root.adopted;
    function sync() {
      const url = new URL(router.location().url, location.origin);
      const target = route(url);
      if (target.invalid) {
        Effect.runSync(
          router.patchSearch(router.location().route, { demo: target.demo }),
        );
      }
      root.send(Message.ChangedLocation({ demo: target.demo }));
      show(target.demo);
    }
    return sync;
  });
