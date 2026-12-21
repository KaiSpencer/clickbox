import { Command, Component, UiSchema } from "@effect/ui";
import { Html, BrowserHost } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { createSqlEditor } from "../services/Editor.ts";
import { mount } from "../mount.ts";

const Message = UiSchema.TaggedEnum({
  ClickedBatch: {},
  CompletedBatch: { checkpoint: Schema.Number, failed: Schema.Boolean },
  FailedBatch: {},
});
class CopyBatch extends Command.Service<CopyBatch>()("playground/CopyBatch", {
  args: { checkpoint: Schema.Number },
  success: Message,
  mode: "queue",
}) {}
const Controls = Html.component({
  name: "Backfill",
  message: Message,
  model: Schema.Struct({
    checkpoint: Schema.Number,
    running: Schema.Boolean,
    failed: Schema.Boolean,
  }),
}).make({
  init: () => ({ checkpoint: 0, running: false, failed: false }),
  update: {
    ClickedBatch: ($) =>
      $.model.running
        ? $.model
        : $.evolve({ running: true }).run(
            CopyBatch.make({ checkpoint: $.model.checkpoint }),
          ),
    FailedBatch: ($) => $.evolve({ running: false }),
    CompletedBatch: ($, { checkpoint, failed }) => ({
      checkpoint,
      failed,
      running: false,
    }),
  },
  view: (h, { checkpoint, running, failed }) => {
    const range =
      checkpoint === 0
        ? "Two batches · Event IDs 1–6"
        : checkpoint === 1
          ? "Next batch · Event IDs 4–6"
          : failed
            ? "Rows differ from the source"
            : "Verified · All rows match the source";
    const label = running
      ? "Running…"
      : checkpoint === 0
        ? "Run backfill"
        : checkpoint === 1
          ? "Resume backfill"
          : "Run again";
    return h.div.attr("class", "toolbar").children(
      h.span.attr("id", "range").children(range),
      h.button
        .attr("class", "primary")
        .attr("id", "batch")
        .disabled(running)
        .on("click", Message.ClickedBatch())
        .children(
          h.svg
            .attr("viewBox", "0 0 24 24")
            .attr("aria-hidden", "true")
            .children(
              h.path
                .attr("d", "M6 4L20 12L6 20Z")
                .attr("stroke", "currentColor")
                .attr("fill", "none")
                .attr("stroke-width", "2"),
            ),
          h.span.attr("id", "batchLabel").children(label),
        ),
    );
  },
});

type Table = {
  name: string;
  total: number;
  columns: [string, string][];
  data: Record<string, unknown>[];
};
type Tables = Map<string, Table>;
type Result =
  | { error: string }
  | { tables: Tables; checkpoint: number; failed?: boolean };
type Options = {
  element: (id: string) => HTMLElement;
  send: (payload: {
    action: "batch";
    sql: string;
    restart: boolean;
  }) => Promise<Result>;
  changed: (tables: Tables, name: string) => void;
  grid: (id: string, data: Table["data"], keys: string[]) => void;
};
export async function backfill({ element, send, changed, grid }: Options) {
  function line(text: string, style: string) {
    const output = document.createElement("span");
    for (const part of text.split(/(--[a-z-]+(?: 1)?)/g)) {
      if (part.startsWith("--")) {
        const code = document.createElement("code");
        code.textContent = part;
        output.append(code);
      } else output.append(part);
    }
    output.append("\n");
    output.className = style;
    element("terminal").append(output);
  }

  const editor = createSqlEditor(
    element("batchEditor"),
    "INSERT INTO event_history\nSELECT id, workspace_id\nFROM events\nWHERE id >= {from:UInt64}\n  AND id < {to:UInt64}",
    () => {},
    "Edit backfill SQL",
  );
  const copy = CopyBatch.toLayer(
    Effect.succeed(({ checkpoint }) =>
      Effect.gen(function* () {
        // A finished job starts over with an empty destination.
        const resuming = checkpoint === 1;
        const terminal = element("terminal");
        const progress = element("progress");
        element("batchEditor").inert = true;
        progress.textContent = resuming
          ? "Copying IDs 4–6…"
          : "Copying IDs 1–3…";
        if (!resuming) terminal.replaceChildren();
        line(
          "$ npx clickbox backfill " +
            (resuming
              ? "resume event_history --ingestion-paused"
              : "run event_history --ingestion-paused --batches 1"),
          "kw",
        );
        terminal.classList.add("busy");
        if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
          yield* Effect.sleep(650);
        const result = yield* Effect.promise(() =>
          send({
            action: "batch",
            sql: editor.state.doc.toString(),
            restart: !resuming,
          }),
        );
        terminal.classList.remove("busy");
        if ("error" in result) {
          line(result.error, "error");
          progress.textContent = checkpoint + " of 2 batches";
          element("batchEditor").inert = resuming;
          return Message.FailedBatch();
        }
        const table = result.tables.get("event_history")!;
        changed(result.tables, table.name);
        grid(
          "copied",
          table.data,
          table.columns.map(([key]) => key),
        );
        element("meter").setAttribute("value", String(result.checkpoint));
        progress.textContent =
          result.checkpoint + " of 2 batches · " + table.total + " rows";
        const state = result.failed
          ? "verification failed"
          : result.checkpoint === 2
            ? "verified"
            : "paused";
        line(
          "event_history · " +
            state +
            " · " +
            result.checkpoint +
            "/2 batches\n",
          result.failed ? "error" : "ty",
        );
        const paused = result.checkpoint === 1;
        element("batchEditor").inert = paused;
        element("batchHint").textContent = paused ? "Read only" : "Editable";
        return Message.CompletedBatch({
          checkpoint: result.checkpoint,
          failed: !!result.failed,
        });
      }),
    ),
  );
  const app = Controls.pipe(Component.provide(copy));
  await mount(BrowserHost.mountEffect(app, {}, element("batch-controls")));
  return editor;
}
