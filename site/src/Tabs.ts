import { UiSchema } from "@effect/ui";
import { Html, HtmlHydrate } from "@effect/ui/html";
import { Effect, Schema } from "effect";

export const clientTabs = [
  { id: "promise-tab", label: "Promise", panel: "client" },
  { id: "effect-tab", label: "Effect", panel: "client" },
];
const nextTab = (key: string, index: number, count: number) =>
  (
    {
      ArrowLeft: (index + count - 1) % count,
      ArrowRight: (index + 1) % count,
      Home: 0,
      End: count - 1,
    } as Record<string, number | undefined>
  )[key];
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
                  const next = nextTab(key, index, items.length);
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
type Host = HTMLElement & { early?: number };
// Goes right after the element around prerendered tabs. Until the script loads,
// it moves the focus and keeps the last tab chosen, which hydrateTabs selects.
const keepEarlyTab = (next: typeof nextTab, host: Host) => {
  host.onclick = host.onkeydown = (event: MouseEvent | KeyboardEvent) => {
    const all = [...host.querySelectorAll<HTMLElement>("[role=tab]")];
    const at = all.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const index = "key" in event ? next(event.key, at, all.length) : at;
    if (index === undefined) return;
    if ("key" in event) {
      event.preventDefault();
      all[index]!.focus();
    }
    host.early = index;
  };
};
export const earlyTabs = `<script>(${keepEarlyTab})(${nextTab},document.currentScript.previousElementSibling)</script>`;
export const hydrateTabs = (
  component: typeof Client,
  id: string,
  items: typeof clientTabs,
  select: (tab: (typeof clientTabs)[number]) => void,
  page: ParentNode = document,
) =>
  Effect.gen(function* () {
    const host = page.querySelector<Host>("#" + id)!;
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
    if (host.early !== undefined)
      root.send(Message.Selected({ index: host.early, focus: false }));
    return (index: number) =>
      root.send(Message.Selected({ index, focus: false }));
  });

export const exampleTabs = ["Parameters", "Aggregates", "Arrays"].map(
  (label, i) => ({ label, id: "example-tab-" + i, panel: "sample-" + i }),
);
export const Examples = tabs("Typed SQL imports", exampleTabs);
