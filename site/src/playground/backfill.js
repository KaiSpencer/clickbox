import { bounds, created, job, progress, steps } from "./job.js";
import { node, print, prompt } from "./terminal.js";

// Chapter 03. One button runs the three commands of a backfill in order. The
// worker copies and verifies real rows, and the table below shows them.
export function backfill({ $, send, grid, changed }) {
  const terminal = $("jobTerminal");
  let step = 0,
    attempts = [];
  const command = () => "npx clickbox backfill " + steps[step].args;
  const label = (text) => ($("jobLabel").textContent = text);
  function idle() {
    step = 0;
    attempts = [];
    label(steps[0].label);
    terminal.replaceChildren(prompt(command(), "busy"));
  }
  function show(tables) {
    const table = tables.get(job);
    changed(tables);
    $("jobProgress").textContent =
      attempts.length + " of " + bounds.length + " batches";
    if (table.total)
      grid(
        "jobRows",
        table.data,
        table.columns.map(([name]) => name),
      );
    else
      $("jobRows").replaceChildren(
        node("p", "", "Empty. The view only counts events added after it."),
      );
  }
  $("jobNext").onclick = async () => {
    if (step === steps.length) return idle();
    const line = prompt(command(), "busy");
    if (step) print(terminal, line);
    else terminal.replaceChildren(line);
    $("jobNext").disabled = true;
    const started = performance.now();
    const result = await send({ action: "batch", batch: step - 1 });
    line.classList.remove("busy");
    $("jobNext").disabled = false;
    if (result.error) return print(terminal, node("p", "", result.error));
    if (step) attempts.push(crypto.randomUUID());
    print(
      terminal,
      node(
        "p",
        "",
        step
          ? progress(attempts, performance.now() - started, result.failed)
          : created("/app"),
      ),
    );
    show(result.tables);
    step++;
    label(steps[step]?.label ?? "Start again");
  };
  idle();
  return { started: () => step > 0 };
}
