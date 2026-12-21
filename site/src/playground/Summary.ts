import { Command, Component, UiSchema } from "@effect/ui";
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
    typescript: Schema.Number,
  },
});
class Refresh extends Command.Service<Refresh>()("Playground/Impact", {
  args: { delay: Schema.Number },
  mode: "switch",
}) {}
const Schedule = Schema.TaggedStruct("Schedule", { delay: Schema.Number });
const Summary = Html.component({
  name: "Summary",
  model: State,
  message: Schema.Union([State, Schedule]),
}).make({
  init: () => State.Checking(),
  update: ($, state) =>
    state._tag === "Schedule"
      ? $.run(Refresh.make({ delay: state.delay }))
      : state,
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
      Analyzed: ({
        changed,
        broken,
        fixed,
        indeterminate,
        views,
        typescript,
      }) => {
        const parts: [number, string][] = [
          [changed, "changed"],
          [broken, "broken"],
          [fixed, "fixed"],
        ];
        if (indeterminate) parts.push([indeterminate, "indeterminate"]);
        parts.push([views, views === 1 ? "affected view" : "affected views"]);
        if (typescript)
          parts.push([
            typescript,
            typescript === 1 ? "TypeScript error" : "TypeScript errors",
          ]);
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
export const summary = (
  element: (id: string) => HTMLElement,
  refresh: (signal: AbortSignal) => Promise<void>,
) =>
  Effect.gen(function* () {
    const layer = Refresh.toLayer(
      Effect.succeed(({ delay }) =>
        Effect.sleep(delay).pipe(Effect.andThen(Effect.promise(refresh))),
      ),
    );
    const root = yield* BrowserHost.mountEffect(
      Summary.pipe(Component.provide(layer)),
      {},
      element("summary"),
    );
    yield* root.adopted;
    return {
      schedule: (delay: number) => root.send(Schedule.make({ delay })),
      checking: () => root.send(State.Checking()),
      failed: (message: string) => root.send(State.Failed({ message })),
      analyzed: (counts: {
        changed: number;
        broken: number;
        fixed: number;
        views: number;
        typescript: number;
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
