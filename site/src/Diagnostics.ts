import { Component, Query, UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { mount } from "./mount.ts";

const failed =
  "Could not check this edit. Try a shorter example or reload the page.";
const source = { sql: Schema.String, code: Schema.String };
const Result = Schema.Struct({
  error: Schema.optional(Schema.String),
  row: Schema.optional(Schema.String),
  nodes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        start: Schema.Number,
        length: Schema.Number,
        text: Schema.String,
      }),
    ),
  ),
});
class Infer extends Query.Service<Infer>()("Home/Infer", {
  args: source,
  success: Result,
  error: Schema.String,
  staleTime: 0,
  idleTimeToLive: "30 seconds",
}) {}
const infer = Infer.toLayer(
  Effect.succeed((input) =>
    Effect.tryPromise({
      try: async (signal) =>
        Schema.decodeUnknownSync(Result)(
          await window.demoRequest(input, signal),
        ),
      catch: () => failed,
    }),
  ),
);
const Message = UiSchema.TaggedEnum({
  Edit: source,
  Sample: { data: Result },
  Inferred: { data: Result },
});
const Diagnostics = Html.component({
  name: "Diagnostics",
  message: Message,
  events: Message,
  model: Schema.Struct({
    draft: Schema.NullOr(Schema.Struct(source)),
    sample: Result,
  }),
  queries: {
    inference: {
      query: Infer,
      args: ({ model }) => model.draft ?? undefined,
      debounce: "300 millis",
      dropPrevious: true,
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? Message.Inferred({ data: result.value })
          : undefined,
    },
  },
})
  .make({
    init: () => ({ draft: null, sample: {} }),
    update: ($, message) =>
      Message.match(message, {
        Sample: ({ data }) => $.evolve({ draft: null, sample: data }),
        Edit: ({ sql, code }) => $.evolve({ draft: { sql, code } }),
        Inferred: () => ($.model.draft ? $.emit(message) : $.model),
      }),
    view: (h, { draft, sample }) => {
      const show = (data: typeof Result.Type) => {
        const issue =
          data.error || data.nodes?.find((n) => n.type === "error")?.text;
        return issue
          ? h.span.class("error").children(issue)
          : h.span(
              data.row === undefined ? "" : "✓  Row = { " + data.row + " }",
            );
      };
      return draft
        ? AsyncResult.match(h.queries.inference, {
            onInitial: () => h.span("Checking…"),
            onFailure: () =>
              show({
                error: failed,
              }),
            onSuccess: ({ value }) => show(value),
          })
        : show(sample);
    },
  })
  .pipe(Component.provide(infer));

export async function diagnostics(
  container: HTMLElement,
  render: (data: typeof Result.Type) => void,
) {
  const root = await mount(
    BrowserHost.mountEffect(Diagnostics, {}, container, {
      onEmit: (event) => {
        if (event._tag === "Inferred") render(event.data);
      },
    }),
  );
  return {
    sample: (data: typeof Result.Type) => root.send(Message.Sample({ data })),
    edit: (sql: string, code: string) => root.send(Message.Edit({ sql, code })),
  };
}
