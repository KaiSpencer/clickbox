import { choices } from "../playground/Examples.ts";
import { icon } from "./content.ts";
export const playground = (
  outputs: string,
  chapters: string,
  examples: string,
  sql: string,
) => `<div id="sandbox">
  <header>
    <a class="brand" href="/"
      ><img src="/favicon.svg" width="28" alt="" />Clickbox</a
    ><span class="slash">/</span>Playground<span
      id="status"
      aria-hidden="true"
    ></span
    ><a href="/docs/">Docs ${icon("arrow-up-right")}</a
    ><button id="reset">${icon("rotate-ccw")} Reset</button>
  </header>
  <main>
    <div id="loading">
      <div class="loadBox">
        <div class="spinner" aria-hidden="true"></div>
        <strong id="loadingText" role="status">Preparing sample data…</strong
        ><button id="retry" hidden>Try again</button>
      </div>
    </div>
    <section id="workspace" aria-busy="true" inert>
      ${chapters}
      <div id="query">
        <svg style="display:none" aria-hidden="true"><defs>${choices.map(([name]) => icon(name).replace("<svg", `<symbol id="example-${name}"`).replace("</svg>", "</symbol>")).join("")}</defs></svg>
        <div class="toolbar">
          <p class="intro" id="tip">${choices[0][3]}</p>
          <button id="tryRename">Rename it for me</button>
        </div>
        ${examples}
        <div class="panes workbench">
          <div>
            <h3>
              ${icon("file-code")} query.sql
              <button class="restore" id="restore" disabled>
                ${icon("rotate-ccw")} Restore
              </button>
            </h3>
            <div id="editor" data-initial-sql="${sql}"></div>
            <div class="controls">
              <div id="params">
                <label>workspaceId · UInt64<input disabled /></label>
              </div>
              <button
                class="primary"
                id="run"
                title="Enter in a value, or Ctrl/⌘ + Enter in the SQL"
                disabled
              >
                ${icon("play")}<span id="runLabel">Run query ↵</span>
              </button>
            </div>
          </div>
          <div>
            <h3>
              <b>TS</b> app.ts <small id="typeStatus">Inferred types</small>
            </h3>
            <pre id="importCode">
import query from "./query.sql";

const rows = await query.run(client, {
  workspaceId: 7n
});
const values = rows.map((row) => row.label);</pre>
            <pre id="types">
type Params = { workspaceId: bigint; }
type Row = { id: bigint; label: string; workspace_id: bigint; }</pre>
            <div id="tsError" role="status"></div>
          </div>
        </div>
          <div class="result">
            ${outputs}
            <div class="scroll" id="results"></div>
            <div class="scroll" id="contents" hidden></div>
          </div>
      </div>
      <div id="migration" hidden>
        <p class="intro">
          Edit the table, then generate the migration. This runs the same
          planner as the CLI.
        </p>
        <div id="changes" class="chips" role="group" aria-label="Example changes">
          <button data-change="add-column">Add a column</button
          ><button data-change="rename-name">Rename a column</button
          ><button data-change="drop-name">Drop a column</button
          ><button data-change="widen-duration">Widen a column</button>
        </div>
        <div class="panes workbench fixed">
            <div>
              <h3>
                ${icon("file-code")} <span id="schemaPath"></span>
                <button class="restore" id="schemaRestore" disabled>
                  ${icon("rotate-ccw")} Restore
                </button>
              </h3>
              <div id="schemaEditor"></div>
              <div class="controls">
                <button class="primary" id="generate">
                  Generate migration ${icon("arrow-right")}
                </button>
              </div>
            </div>
            <div>
              <h3>
                ${icon("square-terminal")} Terminal
                <small>CLI simulation</small>
              </h3>
              <div id="cli" class="terminal" role="log" aria-label="Terminal" tabindex="0"></div>
            <div id="migrationFile" hidden>
              <h3>${icon("file-code")} <span id="migrationPath"></span></h3>
              <pre id="migrationSql"></pre>
            </div>
          </div>
        </div>
      </div>
      <div id="backfill" hidden>
        <p class="intro">
          A new materialized view skips your existing rows. Backfill them in
          verified batches.
        </p>
        <div class="panes workbench fixed">
          <div>
            <h3>${icon("file-code")} workspace_counts_mv.sql</h3>
            <pre id="viewSql"></pre>
            <div class="controls">
              <button class="primary" id="jobNext">
                <span id="jobLabel">Create backfill</span> ${icon("arrow-right")}
              </button>
            </div>
          </div>
          <div>
            <h3>
              ${icon("square-terminal")} Terminal <small>CLI simulation</small>
            </h3>
            <div
              id="jobTerminal"
              class="terminal"
              role="log"
              aria-label="Terminal"
              tabindex="0"
            ></div>
          </div>
        </div>
        <div class="result">
          <h2>
            ${icon("table-2")} workspace_counts
            <small id="jobProgress">0 of 2 batches</small>
          </h2>
          <div id="jobRows" class="scroll">
            <p>Empty. The view only counts events added after it.</p>
          </div>
        </div>
      </div>
      <p class="note">
        ${icon("rotate-ccw")} Reset or reload to restore the sample data.
      </p>
    </section>
  </main>

  <div id="typeHint" role="tooltip" hidden></div>
`;
