import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";

export const chapters = [
  {
    demo: "queries",
    view: "query",
    title: "No-build TypeScript IntelliSense",
    detail: "Import SQL and get typed rows",
  },
  {
    demo: "migrations",
    view: "migration",
    title: "SQL schema & migrations",
    detail: "Edit a table, generate the migration",
  },
  {
    demo: "backfills",
    view: "backfill",
    title: "Materialized view backfills",
    detail: "Fill in the rows a new view missed",
  },
] as const;
const Demo = Schema.Literals(["queries", "migrations", "backfills"]);
export type Demo = typeof Demo.Type;
export const Message = UiSchema.TaggedEnum({
  ClickedChapter: { demo: Demo },
  ChangedLocation: { demo: Demo },
});
const Events = UiSchema.TaggedEnum({ PickedChapter: { demo: Demo } });
export const Chapters = Html.component({
  name: "Chapters",
  model: Schema.Struct({ demo: Demo }),
  message: Message,
  events: Events,
}).make({
  init: () => ({ demo: "queries" }),
  update: {
    ClickedChapter: ($, { demo }) =>
      demo === $.model.demo
        ? $.model
        : $.evolve({ demo }).emit(Events.PickedChapter({ demo })),
    ChangedLocation: ($, { demo }) => $.evolve({ demo }),
  },
  view: (h, model) =>
    h.nav.attr("aria-label", "Playground chapters").children(
      ...chapters.map(({ demo, view, title, detail }, index) =>
        h.button
          .attr("data-view", view)
          .attr("data-demo", demo)
          .attr("aria-pressed", model.demo === demo ? "true" : "false")
          .on("click", Message.ClickedChapter({ demo }))
          .children(h.i("0" + (index + 1)), h.span(title, h.small(detail))),
      ),
    ),
});
