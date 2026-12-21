import { UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";

const Fields = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));
const Message = UiSchema.TaggedEnum({
  ToggledColumns: {},
  ChangedTable: { table: Schema.String, fields: Fields },
});

const Columns = Html.component({
  name: "Columns",
  model: Schema.Struct({
    table: Schema.String,
    fields: Fields,
    expanded: Schema.Boolean,
  }),
  message: Message,
}).make({
  init: () => ({ table: "", fields: [], expanded: false }),
  update: {
    ToggledColumns: ($) => $.evolve({ expanded: (open) => !open }),
    ChangedTable: ($, { table, fields }) => $.evolve({ table, fields }),
  },
  view: (h, { table, fields, expanded }) =>
    h.div.attr("class", "schemaDetails").children(
      h.button
        .attr("aria-expanded", expanded ? "true" : "false")
        .attr("aria-controls", "fields")
        .on("click", Message.ToggledColumns())
        .children(
          fields.length + (fields.length === 1 ? " column" : " columns"),
        ),
      h.dl
        .attr("id", "fields")
        .attr("aria-label", table + " columns")
        .attr("hidden", expanded ? undefined : "")
        .children(
          ...fields.flatMap(([name, type]) => [h.dt(name), h.dd(type)]),
        ),
    ),
});

export const columns = (element: (id: string) => HTMLElement) =>
  Effect.gen(function* () {
    const root = yield* BrowserHost.mountEffect(
      Columns,
      {},
      element("columns"),
    );
    yield* root.adopted;
    return (table: string, fields: typeof Fields.Type) =>
      root.send(Message.ChangedTable({ table, fields }));
  });
