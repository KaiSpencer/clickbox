import { Database, type DatabaseError } from "@clickbox/core";
import { type EditorToken, editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { limitOf, serverException } from "./attempt.ts";
import { fault } from "./changes.ts";

// The parts of the column list, by what they declare. ClickHouse writes each
// definition in one way, so equal parts have equal tokens.
const columnList = Effect.fn("Rebuild.columnList")(function* (sql: string) {
  const tokens = yield* editorTokens(sql);
  const items: EditorToken[][] = [[]];
  let depth = 0;
  let end = 0;
  for (const [i, token] of tokens.entries()) {
    const { text } = token;
    end = i + 1;
    if (/^[)\]}]$/.test(text) && !--depth) break;
    if (depth === 1 && text === ",") items.push([]);
    else if (depth) items.at(-1)!.push(token);
    if (/^[([{]$/.test(text)) depth++;
  }
  return { items, rest: tokens.slice(end).filter((t) => t.text !== ";") };
});
export const declared = Effect.fn("Rebuild.declared")(function* (sql: string) {
  const { items } = yield* columnList(sql);
  const named = new Map(
    items.map((item) => {
      const [first = "", second = ""] = item.map((token) => token.text);
      const other = /^(INDEX|CONSTRAINT|PROJECTION)$/i.test(first);
      const plain = (name: string) => name.replace(/^([`"])([^]*)\1$/, "$2");
      return [
        other
          ? `${first.toUpperCase()} ${plain(second)}`
          : "column " + plain(first),
        item,
      ] as const;
    }),
  );
  // Otherwise one of them would hide the other.
  if (named.size !== items.length)
    return yield* fault(sql, "Two declarations look the same.");
  return named;
});

type Part = { readonly what: string; readonly sql: string };
// Splits tokens before each clause that starts with one of these words outside
// of brackets. A clause has at least one more token, so a name cannot be one.
// What comes before the first clause can be shorter.
const clauses = (tokens: readonly EditorToken[], starts: RegExp) => {
  const found: EditorToken[][] = [[]];
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    if (/^[)\]}]$/.test(token.text)) depth--;
    const words = `${token.text} ${tokens[i + 1]?.text ?? ""}`;
    if (
      !depth &&
      starts.test(words) &&
      (found.length === 1 || found.at(-1)!.length !== 2)
    )
      found.push([]);
    found.at(-1)!.push(token);
    if (/^[([{]$/.test(token.text)) depth++;
  }
  return found;
};
const storage =
  /^((PARTITION|ORDER|SAMPLE) BY|PRIMARY KEY|ENGINE =|SETTINGS |COMMENT |TTL )/i;
// These only store the values of their expression, or a summary of them.
const simpleIndex =
  /^(minmax|set|bloom_filter|ngrambf_v1|tokenbf_v1|sparse_grams|text)$/i;

/**
 * Everything in the definition of a table that ClickHouse computes for each
 * inserted row: from the definition itself, so that nothing is forgotten. The
 * copy names every stored column, so it computes no defaults.
 */
export const computedOnInsert = Effect.fn("Rebuild.computedOnInsert")(
  function* (sql: string) {
    const bytes = Buffer.from(sql);
    const text = (tokens: readonly EditorToken[]) =>
      tokens.length
        ? bytes.toString("utf8", tokens[0]!.begin, tokens.at(-1)!.end)
        : "";
    const { items, rest } = yield* columnList(sql);
    const types = new Map<string, string>();
    const expressions: Part[] = [];
    const checks: Part[] = [];
    // Statements of their own, on {rows}.
    const projections: Part[] = [];
    const unknown: string[] = [];
    let partition: string | undefined;
    for (const item of items) {
      const [first, name, ...body] = item;
      const kind = first!.text.toUpperCase();
      const what = `${kind} ${name?.text ?? ""}`;
      if (kind === "CONSTRAINT") {
        if (/^CHECK$/i.test(body[0]?.text ?? ""))
          checks.push({ what, sql: text(body.slice(1)) });
      } else if (kind === "INDEX" || (kind === "PROJECTION" && isIndex(body))) {
        const at = body.findLastIndex((t) => /^TYPE$/i.test(t.text));
        const from = kind === "INDEX" ? 0 : 1;
        expressions.push({ what, sql: text(body.slice(from, at)) });
        if (kind === "INDEX" && !simpleIndex.test(body[at + 1]?.text ?? ""))
          unknown.push(what);
      } else if (kind === "PROJECTION") {
        const end = closing(body);
        const [select, ...others] = clauses(
          body.slice(1, end),
          /^((GROUP|ORDER) BY|WHERE |HAVING |LIMIT |PREWHERE )/i,
        );
        const [by] = others;
        const columns = text(select!);
        if (others.length > 1 || (by && !/^(GROUP|ORDER)$/i.test(by[0]!.text)))
          unknown.push(what);
        // ClickHouse drops the ORDER BY of a subquery, so select its values.
        else if (by && /^ORDER$/i.test(by[0]!.text))
          projections.push({
            what,
            sql: `${columns}, tuple(${text(by.slice(2))}) FROM {rows}`,
          });
        else
          projections.push({
            what,
            sql: `${columns} FROM {rows} ${text(by ?? [])}`,
          });
      } else if (name)
        types.set(first!.text.replace(/^([`"])([^]*)\1$/, "$2"), name.text);
    }
    for (const clause of clauses(rest, storage)) {
      const [first, second] = clause;
      const what = `${first?.text} ${second?.text}`.toUpperCase();
      if (!/^((PARTITION|ORDER|SAMPLE) BY|PRIMARY KEY)$/.test(what)) continue;
      const key = text(clause.slice(2));
      expressions.push({ what, sql: key });
      if (what === "PARTITION BY") partition = key;
    }
    return { types, expressions, checks, projections, unknown, partition };
  },
);
const isIndex = ([first]: readonly EditorToken[]) =>
  /^INDEX$/i.test(first?.text ?? "");
// The bracket that closes the first one.
const closing = (tokens: readonly EditorToken[]) => {
  let depth = 0;
  return tokens.findIndex(({ text }) => {
    if (/^[([{]$/.test(text)) depth++;
    return /^[)\]}]$/.test(text) && !--depth;
  });
};

// ClickHouse has accepted the definition, so these say that an expression cannot
// be computed outside of a table, and nothing about the rows.
const unfit =
  /^(UNKNOWN_IDENTIFIER|SYNTAX_ERROR|UNKNOWN_FUNCTION|NOT_AN_AGGREGATE|ILLEGAL_AGGREGATION|ILLEGAL_TYPE_OF_ARGUMENT|UNKNOWN_SETTING|SETTING_CONSTRAINT_VIOLATION|READONLY|NOT_IMPLEMENTED|UNSUPPORTED_METHOD)$/;
const row = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ found: Schema.Array(Schema.String) })]),
);

/**
 * An upper limit for the bytes that a read of one row counts. For
 * LowCardinality, a read also counts the position in the dictionary.
 */
export const mostBytes = (
  columns: readonly { readonly name: string; readonly type: string }[],
) =>
  columns
    .map(({ name, type }) =>
      type.includes("LowCardinality(")
        ? `2 * byteSize(${name}) + 8`
        : `byteSize(${name})`,
    )
    .join(" + ");

/**
 * Computes for every row what an insert into the new table computes, and writes
 * nothing. Gives a reason to refuse, or what it could not check.
 */
export const rehearse = Effect.fn("Rebuild.rehearse")(function* (
  table: string,
  definition: Effect.Success<ReturnType<typeof computedOnInsert>>,
  // The old rows with the types of the new table, as a subquery.
  rows: string,
  // Hashes every value of every row, as the last check of the copy does.
  hashed: string,
  // From mostBytes().
  size: string,
  settings: string,
) {
  const db = yield* Database;
  const { projections, partition } = definition;
  const skipped = [...definition.unknown];
  // ClickHouse prefers an alias to a column with the same name.
  const used = [
    rows,
    ...definition.expressions,
    ...definition.checks,
    ...projections,
  ].map((part) => (typeof part === "string" ? part : part.sql));
  let own = "_clickbox";
  while (used.some((sql) => sql.includes(own))) own += "_";
  const main = (expressions: readonly Part[], checks: readonly Part[]) =>
    // Two reads in one statement, because that check reads both tables at once.
    // A limit that stops it then stops this one too.
    // Strings, because settings change how ClickHouse writes other values.
    `SELECT ${hashed} AS ${own}_hash, arrayConcat([${own}_partitions, ${own}_bytes, ${[
      "max_partitions_to_read",
      "max_bytes_to_read",
      "max_bytes_to_read_leaf",
    ]
      .map((name) => `toString(getSetting('${name}'))`)
      .join(
        ", ",
      )}], arrayMap(x -> toString(x), ${own}_broken)) AS found FROM (SELECT [${[
      "toUInt8(0)",
      ...checks.map((c) => `toUInt8(max(ifNull((${c.sql}), 0) = 0))`),
    ].join(", ")}] AS ${own}_broken, toString(${
      // uniqExact() leaves out NULL, which is a partition too.
      partition ? `uniqExact(tuple(${partition}))` : "1"
    }) AS ${own}_partitions, toString(sum(${size})) AS ${own}_bytes, sum(ignore(${[
      "1",
      ...expressions.map((e) => `(${e.sql})`),
    ].join(
      ", ",
    )})) AS ${own}_computed FROM ${rows}) WHERE ${own}_computed = 0 SETTINGS ${settings}`;
  const answered = <A>(effect: Effect.Effect<A, DatabaseError>) =>
    Effect.flatMap(Effect.result(effect), (result) =>
      result._tag === "Success"
        ? Effect.succeed(undefined)
        : serverException(result.failure)
          ? Effect.succeed(result.failure)
          : Effect.fail(result.failure),
    );
  const code = ({ reason }: DatabaseError) => reason ?? "an error";
  // This says nothing about the rows, and the copy needs other time and memory.
  const stopped = (error: DatabaseError) => {
    const limit = limitOf(error);
    if (!limit && !/^(QUERY_WAS_CANCELLED|ABORTED)/.test(error.reason ?? ""))
      return undefined;
    return `The check of all rows of ${table} did not finish: ClickHouse stopped it with ${code(error)}${limit?.setting ? `, because of the setting ${limit.setting}` : ""}. It found nothing wrong with the rows so far. ${limit ? "Raise the limit, then try again." : "Try again."}`;
  };
  // ClickHouse can write values of the rows into its messages, so only the code.
  const failing = ({ what, sql }: Part, error: DatabaseError) =>
    `ClickHouse cannot compute ${what} for every row of ${table}: ${sql.slice(0, 200)} fails with ${code(error)}. Correct those rows or the definition first.`;

  let { expressions, checks } = definition;
  let found = yield* Effect.result(db.rows(main(expressions, checks)));
  if (found._tag === "Failure") {
    if (!serverException(found.failure)) return yield* found.failure;
    const reason = stopped(found.failure);
    if (reason) return { refused: reason, skipped };
    // Compute each one alone, to say which one fails.
    const each = (e: Part) =>
      answered(
        db.rows(
          `SELECT sum(ignore((${e.sql}))) AS ${own}_computed FROM ${rows} SETTINGS ${settings}`,
        ),
      );
    const kept = new Set<Part>();
    const all = [...expressions, ...checks];
    for (const e of all) {
      const error = yield* each(e);
      if (!error) kept.add(e);
      else if (unfit.test(error.reason ?? "")) skipped.push(e.what);
      else return { refused: stopped(error) ?? failing(e, error), skipped };
    }
    if (kept.size === all.length)
      return {
        refused: `ClickHouse cannot read every row of ${table} with the types of the new table: ${code(found.failure)}.`,
        skipped,
      };
    expressions = expressions.filter((e) => kept.has(e));
    checks = checks.filter((e) => kept.has(e));
    found = yield* Effect.result(db.rows(main(expressions, checks)));
    if (found._tag === "Failure") return yield* found.failure;
  }
  const [{ found: answer }] = yield* row(found.success);
  const [partitions, bytes, most, ...rest] = answer.map(BigInt) as [
    bigint,
    bigint,
    bigint,
    ...bigint[],
  ];
  const broken = rest.slice(2);
  const check = checks[broken.indexOf(1n) - 1];
  if (check)
    return {
      refused: `Rows of ${table} break ${check.what}, so the new table would refuse them. Correct or delete them first. This finds them: SELECT * FROM ${table} WHERE ifNull((${check.sql}), 0) = 0`,
      skipped,
    };
  if (most > 0n && partitions > most)
    return {
      refused: `The new table gets ${partitions} partitions, and this account can read only ${most} at once, because of the setting max_partitions_to_read. Raise it first.`,
      skipped,
    };
  // The new table can be larger than the old one, for example because it stores
  // defaults that every read of the old one computes. One percent is for the
  // padding of blocks.
  const needed = (202n * bytes) / 100n;
  for (const [i, name] of [
    "max_bytes_to_read",
    "max_bytes_to_read_leaf",
  ].entries())
    if (rest[i] && needed > rest[i])
      return {
        refused: `The last check of the copy reads both tables, which can be up to ${needed} bytes, and this account can read only ${rest[i]}, because of the setting ${name}. Raise it first.`,
        skipped,
      };
  for (const p of projections) {
    const error = yield* answered(
      db.rows(
        // ClickHouse leaves out keys that depend on others unless told not to.
        `SELECT sum(ignore(*)) AS computed FROM (${p.sql.replace("{rows}", () => rows)}) SETTINGS ${settings}, optimize_group_by_function_keys = 0, optimize_injective_functions_in_group_by = 0`,
      ),
    );
    if (!error) continue;
    if (unfit.test(error.reason ?? "")) skipped.push(p.what);
    else return { refused: stopped(error) ?? failing(p, error), skipped };
  }
  return { refused: undefined, skipped };
});
