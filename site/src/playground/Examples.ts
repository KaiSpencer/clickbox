import { UiSchema } from "@effect/ui";
import { Html, HtmlHydrate } from "@effect/ui/html";
import { Effect, Schema } from "effect";

export const choices = [
  [
    "braces",
    "Typed results",
    "events",
    "Rename label in the SQL. TypeScript shows what breaks in app.ts.",
  ],
  [
    "chart-column",
    "Grouped counts",
    "events",
    "Change workspaceId to count events for another workspace.",
  ],
  [
    "combine",
    "Join with a CTE",
    "events",
    "Join events with boundaries and inspect the inferred row.",
  ],
  [
    "hash",
    "Exact UInt64 values",
    "boundaries",
    "Try 9007199254740993 to see how bigint preserves the ID.",
  ],
  [
    "list-plus",
    "Insert a row",
    "events",
    "Set the values, insert a row, then check Source rows.",
  ],
  [
    "arrow-up-narrow-wide",
    "Widened column",
    "spans",
    "Widen spans.duration_ms in chapter 02 and apply it, then run this again.",
  ],
] as const;
const selection = { index: Schema.NullOr(Schema.Number) };
const Message = UiSchema.TaggedEnum({
  Picked: { index: Schema.Number },
  ChangedTable: selection,
});
const Picked = Schema.TaggedStruct("Picked", { index: Schema.Number });
export const Examples = Html.component({
  name: "QueryExamples",
  model: Schema.Struct(selection),
  message: Message,
  events: Picked,
}).make({
  init: () => ({ index: 0 }),
  update: {
    Picked: ($, { index }) =>
      $.model.index === index
        ? $.model
        : $.evolve({ index }).emit(Picked.make({ index })),
    ChangedTable: ($, { index }) => $.evolve({ index }),
  },
  view: (h, { index }) =>
    h.aside
      .attr("id", "examples")
      .attr("aria-label", "Query examples")
      .children(
        h.strong("Query examples"),
        ...choices.map(([icon, label], i) =>
          h.button
            .attr("aria-pressed", i === index ? "true" : "false")
            .on("click", Message.Picked({ index: i }))
            .children(
              h.svg
                .attr("aria-hidden", "true")
                .attr("viewBox", "0 0 24 24")
                .children(h.use.attr("href", "#example-" + icon).children()),
              " " + label,
            ),
        ),
      ),
});
export const examples = (
  element: (id: string) => HTMLElement,
  select: (index: number, title: string, table: string, tip: string) => void,
) =>
  Effect.gen(function* () {
    const root = yield* HtmlHydrate.hydrateEffect(
      Examples,
      {},
      element("query-examples"),
      JSON.parse(element("query-examples-state").textContent!),
      {
        onEmit: ({ index }) => {
          const [, label, table, tip] = choices[index]!;
          select(
            index,
            index === 0 ? "Typed query results" : label,
            table,
            tip,
          );
        },
      },
    );
    yield* root.adopted;
    return {
      active: () => root.model()?.index,
      table: (index: number | null) =>
        root.send(Message.ChangedTable({ index })),
    };
  });
