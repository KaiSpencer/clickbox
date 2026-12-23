import { parseExact, unmarked } from "@clickbox/core/exact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isDeepStrictEqual } from "node:util";

const node = Schema.Struct({
  type: Schema.String,
  name: Schema.optional(Schema.String),
  name_parts: Schema.optional(Schema.Unknown),
  value: Schema.optional(Schema.Unknown),
  arguments: Schema.optional(
    Schema.Struct({ children: Schema.optional(Schema.Array(Schema.Unknown)) }),
  ),
});
const isNode = Schema.is(node);
const isValue = Schema.is(
  Schema.Struct({ field_type: Schema.String, value: Schema.Unknown }),
);
type Value = { readonly field_type: string; readonly value?: unknown };

const comparisons: Record<string, string> = {
  equals: "=",
  notEquals: "!=",
  less: "<",
  lessOrEquals: "<=",
  greater: ">",
  greaterOrEquals: ">=",
};
const sets: Record<string, string> = { in: "IN", notIn: "NOT IN" };
const patterns: Record<string, string> = { like: "LIKE", notLike: "NOT LIKE" };
const equality = { equals: "=", notEquals: "!=" };

const text = ({ field_type: kind, value }: Value) =>
  kind === "String" && typeof value === "string" ? value : undefined;
// The parser gives numbers as JSON, which rounds larger ones. Two filters that
// differ would then look the same.
const whole = ({ field_type: kind, value }: Value) =>
  /^U?Int64$/.test(kind) &&
  typeof value === "number" &&
  Number.isSafeInteger(value)
    ? value
    : undefined;
const isDate = (value: string) =>
  /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toJSON().slice(0, 10) === value;

// The labels of an enum, as the parser reads them.
const labelsOf = Effect.fn("Backfill.labelsOf")(function* (type: string) {
  const labels = type.match(/'(?:[^'\\]|\\[^]|'')*'/g) ?? [];
  const ast = yield* Effect.option(parseExact("SELECT " + labels.join(", ")));
  const strings = (tree: unknown): string[] =>
    isNode(tree) && tree.type === "Literal" && isValue(tree.value)
      ? [text(tree.value) ?? ""]
      : tree && typeof tree === "object"
        ? Object.values(tree).flatMap(strings)
        : [];
  return ast._tag === "Some" ? strings(ast.value) : [];
});

type Kind = {
  readonly type: RegExp;
  readonly operators: Record<string, string>;
  /** Whether a filter can compare the column with this value. */
  readonly accepts: (
    value: Value,
    type: string,
    labels: readonly string[],
  ) => boolean;
  readonly values: string;
};
/**
 * What a filter can compare. A view filters with the settings of whoever
 * inserts, so only what no setting changes is here. The end-to-end test
 * generates its filters from this list.
 */
export const kinds: readonly Kind[] = [
  {
    type: /^U?Int(8|16|32|64)$/,
    operators: { ...comparisons, ...sets },
    accepts: (value, type) => {
      const n = whole(value);
      const [, unsigned, bits] = /^(U?)Int(\d+)$/.exec(type)!;
      const size = 2 ** (Number(bits) - (unsigned ? 0 : 1));
      return n !== undefined && n < size && n >= (unsigned ? 0 : -size);
    },
    values: "whole numbers that the type can hold, up to 9007199254740991",
  },
  {
    type: /^Decimal\(\d+, ?\d+\)$/,
    operators: { ...comparisons, ...sets },
    accepts: (value, type) => {
      const n = whole(value);
      const [, digits, scale] = /\((\d+), ?(\d+)\)/.exec(type)!;
      return (
        n !== undefined && Math.abs(n) < 10 ** (Number(digits) - Number(scale))
      );
    },
    values: "whole numbers that the type can hold, up to 9007199254740991",
  },
  {
    type: /^Bool$/,
    operators: equality,
    accepts: (value) =>
      value.field_type === "Bool" || [0, 1].includes(whole(value) ?? -1),
    values: "true, false, 1 and 0",
  },
  {
    type: /^String$/,
    operators: { ...comparisons, ...sets, ...patterns },
    accepts: (value) => text(value) !== undefined,
    values: "strings",
  },
  {
    type: /^Enum(8|16)\(/,
    operators: { ...equality, ...sets },
    // Before 26.12, input_format_tsv_enum_as_number makes `e = '1'` find the
    // label with the number 1.
    accepts: (value, _, labels) => {
      const label = text(value);
      return (
        label !== undefined &&
        labels.includes(label) &&
        !/^[+-]?\d+$/.test(label)
      );
    },
    values: "labels of the enum that are not whole numbers",
  },
  {
    type: /^Date$/,
    operators: { ...comparisons, ...sets },
    accepts: (value) => {
      const date = text(value) ?? "";
      return isDate(date) && date >= "1970-01-01" && date <= "2149-06-06";
    },
    values: "days from '1970-01-01' to '2149-06-06'",
  },
  {
    type: /^DateTime\('[^']*'\)$/,
    operators: { ...comparisons, ...sets },
    accepts: (value) => {
      const [date = "", time = "", ...more] = (text(value) ?? "").split(" ");
      return (
        !more.length &&
        isDate(date) &&
        /^([01]\d|2[0-3])(:[0-5]\d){2}$/.test(time) &&
        // A day less on both sides, so that this holds in every time zone.
        date >= "1970-01-02" &&
        date <= "2106-02-06"
      );
    },
    values:
      "times such as '2026-01-31 08:00:00', from 1970-01-02 to 2106-02-06",
  },
];

const string = (value: string) =>
  "'" +
  unmarked(
    value
      .replaceAll("\\", "\\\\")
      .replaceAll("'", "\\'")
      .replaceAll("\n", "\\n"),
  ) +
  "'";
const literal = (value: Value) =>
  text(value) === undefined ? String(value.value) : string(text(value)!);
// These give another value for the same row later, or on another server.
const changing =
  /^(now|today|yesterday|current|utc|rand|generate|uuid|server|host|user|version|uptime|row|block|query|connection)/i;
const listed = (operators: Record<string, string>) =>
  Object.values(operators).join(", ");

/**
 * The filter of a view as SQL, and its columns. Fails with the reason if it has
 * anything whose result can differ between the view and a backfill. Without
 * `types`, only its form is checked.
 */
export const readFilter = Effect.fn("Backfill.readFilter")(function* <E>(
  where: unknown,
  quote: (name: string) => string,
  refuse: (reason: string) => E,
  types?: ReadonlyMap<string, string>,
) {
  const columns = new Set<string>();
  const fail = (reason: string) => Effect.fail(refuse(reason));
  // The type of a column that is not Nullable or LowCardinality itself.
  const column = Effect.fn(function* (tree: unknown) {
    if (!isNode(tree) || tree.type !== "Identifier" || !tree.name) {
      const used = isNode(tree) && tree.type === "Function" ? tree.name : "";
      return yield* fail(
        used
          ? changing.test(used)
            ? `The filter uses ${used}, which can give another result each time.`
            : `The filter uses ${used}. It can only compare columns with fixed values.`
          : "The filter must compare a column on the left with fixed values on the right.",
      );
    }
    const { name } = tree;
    const type = types?.get(name);
    if (tree.name_parts || (types && type === undefined))
      return yield* fail(`The filter uses ${name}, which is not a column.`);
    columns.add(name);
    const plain = type && /^LowCardinality\((.*)\)$/s.exec(type)?.[1];
    const inner = /^Nullable\((.*)\)$/s.exec(plain ?? type ?? "")?.[1];
    return {
      name,
      sql: quote(name),
      type: inner ?? plain ?? type,
      nullable: inner !== undefined,
    };
  });
  const compare = Effect.fn(function* (
    fn: string,
    left: unknown,
    right: unknown,
  ) {
    const { name, sql, type, nullable } = yield* column(left);
    const found: unknown = isNode(right) ? right.value : undefined;
    if (!isNode(right) || right.type !== "Literal" || !isValue(found)) {
      if (isNode(right) && right.type === "Function") yield* column(right);
      return yield* fail(
        `The filter compares ${name} with something else than a fixed value.`,
      );
    }
    const many =
      fn in sets && found.field_type === "Tuple" && Array.isArray(found.value);
    const values = (many ? found.value : [found]) as readonly Value[];
    if (type !== undefined) {
      const kind = kinds.find((k) => k.type.test(type));
      if (!kind)
        return yield* fail(
          type === "DateTime"
            ? `The filter compares ${name}, a DateTime without a time zone. The same text can then mean another time for the view and for the backfill.`
            : `The filter compares ${name}, which has type ${type}. That type is not supported.`,
        );
      if (!(fn in kind.operators))
        return yield* fail(
          `The filter uses ${{ ...comparisons, ...sets, ...patterns }[fn]} for ${name}, which has type ${type}. Supported are ${listed(kind.operators)}.`,
        );
      if (nullable && fn in sets)
        return yield* fail(
          `The filter uses ${sets[fn]} for ${name}, which is Nullable. The setting transform_null_in changes which rows that finds. Use = and OR, or != and AND.`,
        );
      const labels = type.startsWith("Enum") ? yield* labelsOf(type) : [];
      const wrong = values.find((v) => !kind.accepts(v, type, labels));
      if (wrong)
        return yield* fail(
          `The filter compares ${name}, which has type ${type}, with ${wrong.field_type === "Null" ? "NULL" : literal(wrong)}. Supported are ${kind.values}.`,
        );
    }
    const operator = { ...comparisons, ...sets, ...patterns }[fn];
    const list = values.map(literal).join(", ");
    return `${sql} ${operator} ${fn in sets ? "(" + list + ")" : list}`;
  });
  const read = (tree: unknown): Effect.Effect<string, E> =>
    Effect.gen(function* () {
      if (!isNode(tree)) return yield* fail("Clickbox cannot read the filter.");
      const args = tree.arguments?.children ?? [];
      const fn = tree.name ?? "";
      if (tree.type === "Identifier") {
        const { name, sql, type } = yield* column(tree);
        if (type !== undefined && type !== "Bool")
          return yield* fail(
            `The filter uses ${name} as a condition, which has type ${type}. Only a Bool can stand alone. Compare it with a value, such as ${name} = 1.`,
          );
        return sql;
      }
      if (tree.type !== "Function")
        return yield* fail(
          "The filter must consist of comparisons between a column and fixed values.",
        );
      if (fn === "not" && args.length === 1)
        return `NOT (${yield* read(args[0])})`;
      if (fn === "and" || fn === "or") {
        // This includes BETWEEN, which the parser reads as two comparisons.
        const parts = yield* Effect.forEach(args, (arg) =>
          Effect.map(read(arg), (sql) =>
            isNode(arg) && /^(and|or|not)$/.test(arg.name ?? "")
              ? "(" + sql + ")"
              : sql,
          ),
        );
        return parts.join(fn === "and" ? " AND " : " OR ");
      }
      if ((fn === "isNull" || fn === "isNotNull") && args.length === 1)
        return `${(yield* column(args[0])).sql} IS ${fn === "isNull" ? "" : "NOT "}NULL`;
      if (
        args.length === 2 &&
        (fn in comparisons || fn in sets || fn in patterns)
      )
        return yield* compare(fn, args[0], args[1]);
      // This always fails, because a function is no column.
      return (yield* column(tree)).sql;
    });
  const sql = yield* read(where);
  // Nothing may be left out or read in another way.
  const again = yield* Effect.option(parseFilter(sql));
  if (again._tag === "None" || !isDeepStrictEqual(again.value, where))
    return yield* fail(
      "Clickbox cannot write this filter in the same way again. Write each comparison with an operator, such as status = 'paid'.",
    );
  return { sql, columns: [...columns] };
});

const isFiltered = Schema.is(
  Schema.Struct({
    list_of_selects: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({ where: Schema.optional(Schema.Unknown) }),
      ]),
    }),
  }),
);
/** The WHERE of a query, or nothing if it has none. */
export const whereOf = (ast: unknown) =>
  isFiltered(ast) ? ast.list_of_selects.children[0].where : undefined;
/** Every column that a filter reads. */
export const namesIn = (tree: unknown): string[] => [
  ...new Set(
    isNode(tree) && tree.type === "Identifier"
      ? [tree.name ?? ""]
      : tree && typeof tree === "object"
        ? Object.values(tree).flatMap(namesIn)
        : [],
  ),
];
export const parseFilter = (sql: string) =>
  Effect.map(parseExact("SELECT 1 FROM t WHERE " + sql), whereOf);
