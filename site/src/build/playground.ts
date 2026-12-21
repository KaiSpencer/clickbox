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
        ${examples}
        <div class="queryBody">
          <div class="toolbar">
            <div>
              <h1>Typed query results</h1>
              <p id="tip">
                Rename <code>label</code> in the SQL. TypeScript shows what
                breaks in <code>app.ts</code>.
              </p>
            </div>
            <button id="tryRename">Rename it for me</button>
          </div>
          <div class="panes">
            <div>
              <h3>
                ${icon("file-code")} query.sql
                <button id="restore" disabled>
                  ${icon("rotate-ccw")} Restore SQL
                </button>
              </h3>
              <div class="schemaBar">
                ${icon("database")}<select
                  id="tables"
                  aria-label="Query table"
                ></select>
                <div id="columns"></div>
              </div>
              <div id="editor" data-initial-sql="${sql}"></div>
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
          <div class="result">
            ${outputs}
            <div class="scroll" id="results"></div>
            <div class="scroll" id="contents" hidden></div>
          </div>
        </div>
      </div>
      <div id="migration" hidden>
        <p class="intro">
          Edit the table, then generate the migration. This runs the same
          planner as the CLI.
        </p>
        <div id="changes" role="group" aria-label="Example changes">
          <button data-change="add-column">Add a column</button
          ><button data-change="rename-name">Rename a column</button
          ><button data-change="drop-name">Drop a column</button
          ><button data-change="widen-duration">Widen a column</button>
        </div>
        <div class="generate">
          <div class="panes">
            <div>
              <h3>
                ${icon("file-code")} <span id="schemaPath"></span>
                <button id="schemaRestore" disabled>
                  ${icon("rotate-ccw")} Restore
                </button>
              </h3>
              <div id="schemaEditor"></div>
            </div>
          </div>
          <button class="primary" id="generate">
            Generate migration ${icon("arrow-right")}
          </button>
          <div class="panes">
            <div>
              <h3>
                ${icon("square-terminal")} Terminal
                <small>CLI simulation</small>
              </h3>
              <div id="cli" role="log" aria-label="Terminal"></div>
            </div>
            <div id="migrationFile" hidden>
              <h3>${icon("file-code")} <span id="migrationPath"></span></h3>
              <pre id="migrationSql"></pre>
            </div>
          </div>
        </div>
        <div class="result" id="affects" hidden>
          <h2 id="affectsTitle"></h2>
          <ul id="affectsList"></ul>
        </div>
      </div>
      <div id="backfill" hidden>
        <p class="intro">
          Copy past events into <code>event_history</code>. Run the first batch,
          inspect the rows, then resume to copy the rest and verify the result.
        </p>
        <div id="batch-controls"></div>
        <div class="panes">
          <div>
            <h3>
              ${icon("file-code")} backfill.sql
              <small id="batchHint">${icon("pencil")} Editable</small>
            </h3>
            <div id="batchEditor"></div>
          </div>
          <div>
            <h3>
              ${icon("square-terminal")} Terminal <small>CLI simulation</small>
            </h3>
            <pre id="terminal" role="log">
Run the backfill to see the commands and progress here.</pre>
          </div>
        </div>
        <div class="result">
          <h2>
            ${icon("table-2")} event_history
            <small id="progress">0 of 2 batches</small>
          </h2>
          <progress
            id="meter"
            value="0"
            max="2"
            aria-label="Batches completed"
          ></progress>
          <div id="copied" class="scroll">
            <pre>Rows will appear here after the first batch.</pre>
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
