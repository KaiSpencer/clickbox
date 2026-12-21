import { Command, Component, UiSchema } from "@effect/ui";
import { Html, HtmlHydrate } from "@effect/ui/html";
import { Effect, Schema } from "effect";
const Panel = Schema.Literals(["results", "contents"]);
const checkArgs = { auto: Schema.Boolean };
class Check extends Command.Service<Check>()("Playground/Check", {
  args: checkArgs,
  mode: "switch",
}) {}
const Message = UiSchema.TaggedEnum({
  Selected: { panel: Panel },
  Check: checkArgs,
  ChangedSource: { total: Schema.Number },
  ChangedStatus: { status: Schema.String },
});
const Events = UiSchema.TaggedEnum({ Shown: { panel: Panel } });
const Results = Html.component({
  name: "Results",
  message: Message,
  events: Events,
  model: Schema.Struct({
    panel: Panel,
    status: Schema.String,
    source: Schema.String,
  }),
}).make({
  init: () => ({ panel: "results", source: "", status: "" }),
  update: {
    Check: ($, { auto }) => $.run(Check.make({ auto })),
    Selected: ($, { panel }) =>
      $.evolve({ panel }).emit(Events.Shown({ panel })),
    ChangedSource: ($, { total }) =>
      $.evolve({ source: total > 50 ? "50 of " + total : String(total) }),
    ChangedStatus: ($, { status }) => $.evolve({ status }),
  },
  view: (h, { panel, source, status }) =>
    h.div.attr("class", "tabs").children(
      h.button
        .attr("data-output", "results")
        .attr("aria-pressed", panel === "results" ? "true" : "false")
        .on("click", Message.Selected({ panel: "results" }))
        .children("Results"),
      h.button
        .attr("data-output", "contents")
        .attr("aria-pressed", panel === "contents" ? "true" : "false")
        .on("click", Message.Selected({ panel: "contents" }))
        .children(
          "Source rows ",
          h.span.attr("id", "sourceCount").children(source),
        ),
      h.small
        .attr("id", "count")
        .attr("role", "status")
        .attr("hidden", panel === "results" ? undefined : "")
        .children(status),
    ),
});
// Static rendering never issues editor commands.
export const StaticResults = Results.pipe(
  Component.provide(Check.toLayer(() => Effect.void)),
);
export const results = (
  element: (id: string) => HTMLElement,
  check: (auto: boolean, signal: AbortSignal) => Promise<void>,
) =>
  Effect.gen(function* () {
    const layer = Check.toLayer(
      Effect.succeed(({ auto }) =>
        Effect.sleep(auto ? 0 : 240).pipe(
          Effect.andThen(Effect.promise((signal) => check(auto, signal))),
        ),
      ),
    );
    const root = yield* HtmlHydrate.hydrateEffect(
      Results.pipe(Component.provide(layer)),
      {},
      element("outputs"),
      JSON.parse(element("outputs-state").textContent!),
      {
        onEmit: ({ panel }) => {
          element("results").hidden = panel !== "results";
          element("contents").hidden = panel !== "contents";
        },
      },
    );
    yield* root.adopted;
    return {
      check: (auto = false) => root.send(Message.Check({ auto })),
      show: () => root.send(Message.Selected({ panel: "results" })),
      source: (total: number) => root.send(Message.ChangedSource({ total })),
      status: (status: string) => root.send(Message.ChangedStatus({ status })),
    };
  });
