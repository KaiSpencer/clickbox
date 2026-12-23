import { UiSchema } from "@effect/ui";
import { Html, HtmlHydrate } from "@effect/ui/html";
import { Effect, Schema } from "effect";

export const clientTabs = [
  { id: "promise-tab", label: "Promise", panel: "client" },
  { id: "effect-tab", label: "Effect", panel: "client" },
];
const Message = UiSchema.TaggedEnum({
  Selected: { index: Schema.Number, focus: Schema.Boolean },
});
export function tabs(name: string, items: typeof clientTabs) {
  return Html.component({
    name,
    model: Schema.Struct({ active: Schema.Number }),
    message: Message,
    events: Message,
  }).make({
    init: () => ({ active: 0 }),
    update: ($, message) => $.evolve({ active: message.index }).emit(message),
    view: (h, { active }) =>
      h.div
        .attr("role", "tablist")
        .attr("aria-label", name)
        .children(
          ...items.map(({ id, label, panel }, index) =>
            h.button
              .attr("id", id)
              .attr("role", "tab")
              .attr("aria-controls", panel)
              .attr("aria-selected", index === active ? "true" : "false")
              .attr("tabindex", index === active ? "0" : "-1")
              .on("click", Message.Selected({ index, focus: false }))
              .on(
                "keydown",
                ({ key }) => {
                  const next = (
                    {
                      ArrowLeft: (index + items.length - 1) % items.length,
                      ArrowRight: (index + 1) % items.length,
                      Home: 0,
                      End: items.length - 1,
                    } as Record<string, number>
                  )[key];
                  return next === undefined
                    ? undefined
                    : Message.Selected({ index: next, focus: true });
                },
                { preventDefault: true },
              )
              .children(label),
          ),
        ),
  });
}
export const Client = tabs("Client", clientTabs);
// Goes on the element around prerendered tabs. It keeps the clicks and key
// presses from before the script loads, and hydrateTabs replays them.
export const keepEarlyInput =
  'onclick="(this.early ??= []).push(event)" onkeydown="(this.early ??= []).push(event)"';
export const hydrateTabs = (
  component: typeof Client,
  id: string,
  items: typeof clientTabs,
  select: (tab: (typeof clientTabs)[number]) => void,
  page: ParentNode = document,
) =>
  Effect.gen(function* () {
    const host = page.querySelector<
      HTMLElement & { early?: (MouseEvent | KeyboardEvent)[] }
    >("#" + id)!;
    const root = yield* HtmlHydrate.hydrateEffect(
      component,
      {},
      host,
      JSON.parse(page.querySelector("#" + id + "-state")!.textContent!),
      {
        onEmit: ({ index, focus }) => {
          const tab = items[index]!;
          select(tab);
          if (focus) page.querySelector<HTMLElement>("#" + tab.id)!.focus();
        },
      },
    );
    yield* root.adopted;
    host.onclick = host.onkeydown = null;
    for (const event of host.early ?? []) {
      // Starting the page moves its content, which drops the focus. Give it
      // back, unless the reader has moved on.
      if (document.activeElement === document.body)
        (event.target as HTMLElement).focus({ preventScroll: true });
      if (event.type === "click" || host.contains(document.activeElement))
        event.target!.dispatchEvent(
          event instanceof KeyboardEvent
            ? new KeyboardEvent(event.type, event)
            : new MouseEvent(event.type, event),
        );
    }
    delete host.early;
    return (index: number) =>
      root.send(Message.Selected({ index, focus: false }));
  });

export const exampleTabs = ["Parameters", "Aggregates", "Arrays"].map(
  (label, i) => ({ label, id: "example-tab-" + i, panel: "sample-" + i }),
);
export const Examples = tabs("Typed SQL imports", exampleTabs);
