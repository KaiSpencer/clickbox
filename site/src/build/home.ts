import { icon, repo, installActions } from "./content.ts";
export const home = (logo: string, tabs: string) => `<body>
  <nav>
    <a href="#top" class="brand">${icon("box")} Clickbox</a>
    <a href="docs/index.html">Docs</a><a href="/playground/">Playground</a
    ><a href="#migrate">Migrations</a>
    <a href="${repo}" aria-label="GitHub">${icon("github")}</a>
  </nav>
  <header id="top">
    ${logo}
    <h1>Clickbox</h1>
    <p class="tag">The ClickHouse toolbox I always wanted.</p>
    <p>
      Typed SQL imports, offline query checks and migrations for TypeScript.
    </p>
    ${installActions(`<a href="docs/index.html#getting-started">Get started ${icon("arrow-right")}</a>`)}
  </header>
  <main>
    <section id="imports">
      <h2>Write SQL. Get TypeScript.</h2>
      <p>
        Import a <code>.sql</code> file directly. Rename a column and TypeScript
        shows you exactly where your code needs to change.
      </p>
      <div class="frame" id="playground">
        <div class="pair">
          <div>
            <div class="bar">
              ${icon("database")} get_events.sql
              <span class="hint" id="sql-hint">Hover for types</span>
            </div>
            <pre id="sql"></pre>
            <div id="sql-editor" hidden></div>
          </div>
          <div>
            <div class="bar">
              <b>TS</b> app.ts <span class="hint">Hover for types</span>
            </div>
            <div class="ts-editor">
              <pre id="ts"></pre>
              <textarea
                hidden
                aria-label="Edit TypeScript"
                wrap="off"
                spellcheck="false"
              ></textarea>
            </div>
          </div>
        </div>
        <div class="status">
          <span id="diagnostic"></span
          ><button id="edit">Edit code ${icon("pencil")}</button>
        </div>
      </div>
      <small
        ><span id="mode">Hover over a column or variable to see its type</span>
        · <a href="/playground/">Open playground ↗</a> ·
        <a href="docs/index.html#editor">Editor setup ↗</a></small
      >
    </section>
    <section id="check">
      <h2>Catch broken queries before deployment.</h2>
      <p>
        Check queries against your migrations locally or in CI. No running
        ClickHouse server required.
      </p>
      <div class="frame">
        <ol
          class="check-flow"
          aria-label="Example offline checks across a schema change"
        >
          <li>
            <strong>Original query</strong>
            <code>id UInt64<br />name String</code>
            <code><em>SELECT</em> id, name<br /><em>FROM</em> events</code>
            <div class="check-terminal">
              <code><em>$</em> npx clickbox check --offline queries</code>

              <code>0 errors, 1 file checked (offline)</code>
              <span class="passed">${icon("circle-check")} Passed · exit 0</span>
            </div>
            ${icon("arrow-right")}
          </li>
          <li>
            <strong>Column renamed</strong>
            <code>id UInt64<br /><mark>display_name</mark> String</code>
            <code
              ><em>SELECT</em> id, <span class="invalid">name</span><br /><em
                >FROM</em
              >
              events</code
            >
            <div class="check-terminal">
              <code><em>$</em> npx clickbox check --offline queries</code>
              <code class="error"
                >queries/events.sql error<br />CB1003 UNKNOWN_IDENTIFIER</code
              >
              <code>1 error, 1 file checked (offline)</code>
              <span class="error">${icon("circle-x")} Failed · exit 1</span>
            </div>
            ${icon("arrow-right")}
          </li>
          <li>
            <strong>Query updated</strong>
            <code>id UInt64<br />display_name String</code>
            <code
              ><em>SELECT</em> id, <mark>display_name</mark>
              <em>AS</em> name<br /><em>FROM</em> events</code
            >
            <div class="check-terminal">
              <code><em>$</em> npx clickbox check --offline queries</code>

              <code>0 errors, 1 file checked (offline)</code>
              <span class="passed">${icon("circle-check")} Passed · exit 0</span>
            </div>
          </li>
        </ol>
      </div>
    </section>
    <section id="migrate">
      <h2>Manage your schema in SQL.</h2>
      <p>
        Add a column to your table definition. Clickbox compares it with your
        migration history and writes the <code>ALTER TABLE</code> statement for
        you.
      </p>
      <div class="frame migration-flow">
        <div class="migration-pair">
          <div>
            <strong>${icon("database")} schema/events.sql</strong>
            <pre><em>CREATE TABLE</em> events (
  id UInt64,
  <mark>country String</mark>
) <em>ENGINE</em> = MergeTree <em>ORDER BY</em> id;</pre>
            <div class="check-terminal">
              <code><em>$</em> npx clickbox migrate check</code>
              <code class="error"
                >events: Desired schema differs from migration history.</code
              >
              <span class="error">${icon("circle-x")} Failed · exit 1</span>
            </div>
          </div>
          ${icon("arrow-right")}
          <div>
            <strong>${icon("file-code")} Generated migration</strong>
            <pre><em>ALTER TABLE</em> events
<em>ADD COLUMN</em> <mark>country String</mark>;</pre>
            <div class="check-terminal">
              <code><em>$</em> npx clickbox migrate generate add_country</code>
              <code
                >ALTER TABLE events ADD COLUMN country String;<br />Created
                migrations/20261219222041_add_country/migration.sql</code
              >
              <code><em>$</em> npx clickbox migrate check</code>
              <code>Replayed 2 statements in chDB</code>
              <span class="passed">${icon("circle-check")} Passed · exit 0</span>
            </div>
          </div>
        </div>
        <div class="migration-note">
          ${icon("circle-check")}
          <span
            >Run <code>npx clickbox migrate check</code> in CI to catch schema
            edits that are missing a migration. Commit the generated SQL
            alongside the table definition.</span
          >
        </div>
      </div>
      <small
        ><a href="docs/index.html#migrations/generate-a-migration"
          >Generate and review migrations ↗</a
        ></small
      >

      <h3>Resume a materialized view backfill.</h3>
      <p>
        With ingestion paused, process one batch at a time and verify the
        result.
      </p>
      <div class="frame">
        <div class="bar">${icon("history")} totals · simulation</div>
        <pre id="progress"></pre>
      </div>

      <small
        ><a href="docs/index.html#backfills"
          >Read the backfill requirements ↗</a
        ></small
      >
    </section>
    <section id="clients">
      <h2>First-class clients.</h2>
      <p>
        Run the same SQL import with Effect or Promises. Both infer the same
        parameters and result rows.
      </p>

      <div class="frame">
        <div class="bar">
          ${tabs}
          <span class="hint">Hover for types</span>
        </div>
        <pre id="client" role="tabpanel" aria-labelledby="effect-tab"></pre>
      </div>
    </section>
  </main>
  <footer>
    <a class="primary" href="docs/index.html#getting-started"
      >Check your first query ${icon("arrow-right")}</a
    ><a href="${repo}">GitHub ↗</a>
  </footer>
  <div id="type-tip" role="tooltip" hidden></div>
`;
