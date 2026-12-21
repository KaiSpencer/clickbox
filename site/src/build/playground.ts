import { icon } from "./content.ts";
export const playground = (
  tabs: string,
  outputs: string,
  chapters: string,
  sql: string,
) => `<body>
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
        <aside id="examples" aria-label="Query examples">
          <strong>Query examples</strong>
          <button aria-pressed="true">${icon("braces")} Typed results</button>
          <button aria-pressed="false">
            ${icon("chart-column")} Grouped counts
          </button>
          <button aria-pressed="false">${icon("combine")} Join with a CTE</button>
          <button aria-pressed="false">${icon("hash")} Exact UInt64 values</button>
          <button aria-pressed="false">${icon("list-plus")} Insert a row</button>
          <button aria-pressed="false">
            ${icon("arrow-up-narrow-wide")} Widened column
          </button>
        </aside>
        <div class="queryBody">
          <div class="toolbar">
            <div>
              <h1>Typed query results</h1>
              <p id="tip">
                Rename <code>label</code> in the SQL and watch the row type
                change.
              </p>
            </div>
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
                <div id="fields">
                  <span>id <em>UInt64</em></span
                  ><span>workspace_id <em>UInt64</em></span
                  ><span>name <em>String</em></span>
                </div>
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
});</pre>
              <pre id="types">
type Params = { workspaceId: bigint; }
type Row = { id: bigint; label: string; workspace_id: bigint; }</pre>
            </div>
            <div class="controls">
              <div id="params">
                <label>workspaceId · UInt64<input disabled /></label>
              </div>
              <button class="primary" id="run" disabled>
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
          Edit the saved schema SQL. Every saved query, insert and materialised
          view is checked against your edit before anything runs, using the same
          analyzer and planner as the CLI.
        </p>
        <section id="guide" class="result" aria-labelledby="guideTitle">
          <h2 id="guideTitle">
            ${icon("route")} Guided example
            <small>Widen a column and follow the impact</small>
          </h2>
          <ol>
            <li>
              <button data-step="widen-duration">
                <i>1</i
                ><span
                  >Widen the column<small
                    ><code>spans.duration_ms</code> to
                    <code>UInt64</code></small
                  ></span
                >
              </button>
            </li>
            <li>
              <button data-step="repair-binding">
                <i>2</i
                ><span
                  >Repair the insert<small
                    >Bind <code>durationMs</code> as <code>UInt64</code></small
                  ></span
                >
              </button>
            </li>
            <li>
              <button data-step="repair-callers">
                <i>3</i
                ><span
                  >Repair the callers<small
                    >Pass durations as <code>bigint</code></small
                  ></span
                >
              </button>
            </li>
            <li>
              <button data-step="review">
                <i>4</i
                ><span
                  >Review and apply<small
                    >Then run <code>slow-traces</code></small
                  ></span
                >
              </button>
            </li>
          </ol>
          <p id="guideNote" role="status">
            Each step edits the files below. The results come from the analysis.
          </p>
          <button id="runSlow" hidden>
            ${icon("play")} Run slow-traces on the sandbox
          </button>
        </section>
        <div class="toolbar">
          <label class="field" for="scenario"
            >${icon("git-compare-arrows")} Try another change<select id="scenario">
              <option value="">Choose a change…</option>
            </select></label
          ><button id="revertAll" disabled>
            ${icon("rotate-ccw")} Discard edits
          </button>
        </div>
        <div class="impact">
          <div class="side">
            <div class="panes">
              <div>
                <h3>
                  ${icon("file-code")}<select
                    id="file"
                    aria-label="Project file"
                  ></select
                  ><small id="fileState">${icon("pencil")} Editable</small>
                </h3>
                <div id="fileEditor"></div>
                <ul id="fileDiagnostics" class="diagnostics" hidden></ul>
                <div id="caller" hidden>
                  <h3>
                    <b>TS</b> <span id="callerName">caller.ts</span>
                    <small id="callerState"></small>
                  </h3>
                  <div id="callerEditor"></div>
                  <ul id="callerDiagnostics" class="diagnostics" hidden></ul>
                </div>
                <div class="controls" id="runBar" hidden>
                  <div id="runParams"></div>
                  <button class="primary" id="runFile">
                    ${icon("play")} Run on sandbox
                  </button>
                  <p id="runNote"></p>
                </div>
              </div>
            </div>
            <div class="result" id="runResult" hidden>
              <h2>
                ${icon("table-2")} <span id="runTitle">Results</span>
                <small id="runCount" role="status"></small>
              </h2>
              <div class="scroll" id="runRows"></div>
            </div>
          </div>
          <div class="result" id="preview" aria-busy="false">
            <div class="tabs">${tabs}
              <small id="previewState"></small>
            </div>
            <p id="summary" role="status" aria-live="polite"></p>
            <div
              role="tabpanel"
              id="impactPanel"
              aria-labelledby="tab-impact"
              tabindex="0"
            ></div>
            <div
              role="tabpanel"
              id="planPanel"
              aria-labelledby="tab-plan"
              tabindex="0"
              hidden
            >
              <div id="planBody"></div>
              <div class="applyBar">
                <button class="primary" id="apply" disabled>
                  ${icon("check")} Apply to sandbox
                </button>
                <p id="applyNote"></p>
              </div>
            </div>
            <div
              role="tabpanel"
              id="reportPanel"
              aria-labelledby="tab-report"
              tabindex="0"
              hidden
            >
              <p class="caption">
                Rendered from this browser analysis by the report code the CLI
                uses for
                <code>clickbox check --source desired --compare history</code>.
              </p>
              <pre id="report"></pre>
            </div>
          </div>
        </div>
        <p class="note" id="fidelity">
          ${icon("info")}<span
            >Previews run in this browser on ClickHouse
            <span id="engine">…</span>. Apply runs only statements that behave
            here as on MergeTree.
            <a href="/docs/#migrations/try-it-in-the-playground"
              >What runs here</a
            ></span
          >
        </p>
        <div class="result" id="changed" hidden>
          <h2 id="changedTitle"></h2>
          <div id="changedRows" class="scroll"></div>
        </div>
        <div class="result">
          <h2>${icon("history")} Migration history</h2>
          <div id="log">No migrations applied yet.</div>
        </div>
        <template id="kinds"
          >${icon("search")}${icon("list-plus")}${icon("rows-3")}${icon("file-code")}</template
        >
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
