import { UiSchema } from "@effect/ui";
import { Html, BrowserHost } from "@effect/ui/html";
import { Effect, Schema } from "effect";
const State = UiSchema.TaggedEnum({
  Checking: {},
  Failed: { message: Schema.String },
  Analyzed: {
    changed: Schema.Number,
    broken: Schema.Number,
    fixed: Schema.Number,
    indeterminate: Schema.Number,
    views: Schema.Number,
  },
});
const Summary = Html.component({
  name: "Summary",
  model: State,
  message: State,
}).make({
  init: () => State.Checking(),
  update: (_, state) => state,
  view: (h, state) =>
    State.match(state, {
      Checking: () =>
        h.span
          .attr("class", "outdated")
          .children("Outdated · checking your edit…"),
      Failed: ({ message }) =>
        h.span(
          h.span.attr("class", "status error").children("error"),
          " ",
          message,
        ),
      Analyzed: ({ changed, broken, fixed, indeterminate, views }) => {
        const parts: [number, string][] = [
          [changed, "changed"],
          [broken, "broken"],
          [fixed, "fixed"],
        ];
        if (indeterminate) parts.push([indeterminate, "indeterminate"]);
        parts.push([views, views === 1 ? "affected view" : "affected views"]);
        return h.span(
          ...parts.flatMap(([count, label], i) => [
            i ? " · " : "",
            h.span
              .attr("class", count ? "count some" : "count")
              .children(h.b(String(count)), " " + label),
          ]),
        );
      },
    }),
});
export const summary = (element: (id: string) => HTMLElement) =>
  Effect.gen(function* () {
    const root = yield* BrowserHost.mountEffect(
      Summary,
      {},
      element("summary"),
    );
    yield* root.adopted;
    return {
      checking: () => root.send(State.Checking()),
      failed: (message: string) => root.send(State.Failed({ message })),
      analyzed: (counts: {
        changed: number;
        broken: number;
        fixed: number;
        views: number;
        indeterminate?: number;
      }) =>
        root.send(
          State.Analyzed({
            ...counts,
            indeterminate: counts.indeterminate ?? 0,
          }),
        ),
    };
  });
