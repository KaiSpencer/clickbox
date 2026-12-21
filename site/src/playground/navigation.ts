import { HtmlHydrate } from "@effect/ui/html";
import { Effect } from "effect";
import { Chapters, chapters, Message, type Demo } from "./Chapters.ts";

export function route(url: URL) {
  const requested = url.searchParams.get("demo");
  const impact = requested === "impact";
  const chapter = chapters.find(
    (c) => c.demo === (impact ? "migrations" : requested),
  );
  return {
    demo: chapter?.demo ?? "queries",
    impact,
    invalid: !chapter && requested !== null,
  };
}
export const navigation = (
  element: (id: string) => HTMLElement,
  measure: (demo: Demo) => void,
  impact: () => void,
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
          const url = new URL(location.href);
          url.searchParams.set("demo", demo);
          history.pushState(null, "", url);
          show(demo);
        },
      },
    );
    yield* root.adopted;
    function sync() {
      const url = new URL(location.href);
      const target = route(url);
      if (target.invalid) {
        url.searchParams.set("demo", target.demo);
        history.replaceState(null, "", url);
      }
      if (target.impact) impact();
      root.send(Message.ChangedLocation({ demo: target.demo }));
      show(target.demo);
    }
    return sync;
  });
