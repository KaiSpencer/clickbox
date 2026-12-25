import { parseExact, unmarked } from "@clickbox/core/exact";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { Backfill } from "../backfill.ts";
import { effective } from "../catalog.ts";
import { exchange } from "../model.ts";
import { definedViews, viewParts } from "../definition.ts";
import { fault, reconstruct, type Snapshot } from "../schema.ts";
import { externalSteps, load, type MigrationSteps } from "../source.ts";
import { plainDeep, stateType } from "../state-type.ts";
import { isShared } from "../cluster.ts";
import { plainSteps } from "../replicated.ts";
import { refuseServerDays, refuseServerQueries } from "./servers.ts";
import { validateDeployment } from "../validate.ts";
import { decodeSpec, loadDefinition, planDefinition } from "./planner.ts";
import {
  bounds,
  type Checked,
  dayOf,
  daysOf,
  filtered,
  timeZone,
  type Spec,
} from "./ranges.ts";
import { readFilter, whereOf } from "./filter.ts";
import { definitionsOf } from "./checked.ts";

const identifier = Schema.Struct({
  type: Schema.Literal("Identifier"),
  name: Schema.String,
  alias: Schema.optional(Schema.String),
});
const call = Schema.Struct({
  type: Schema.Literal("Function"),
  name: Schema.String,
  alias: Schema.optional(Schema.String),
  arguments: Schema.Struct({
    children: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
});
const isIdentifier = Schema.is(identifier);
const isCall = Schema.is(call);
const isAsterisk = Schema.is(
  Schema.Struct({ type: Schema.Literal("Asterisk") }),
);
const selectQuery = Schema.is(
  Schema.Struct({
    list_of_selects: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          select: Schema.Struct({ children: Schema.Array(Schema.Unknown) }),
          group_by: Schema.Struct({ children: Schema.Array(Schema.Unknown) }),
        }),
      ]),
    }),
  }),
);
const isSelection = Schema.is(
  Schema.Struct({
    list_of_selects: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          select: Schema.Struct({ children: Schema.Tuple([Schema.Unknown]) }),
        }),
      ]),
    }),
  }),
);
const storage = Schema.is(
  Schema.Struct({
    storage: Schema.Struct({
      engine: Schema.Struct({
        name: Schema.String,
        arguments: Schema.optional(Schema.Unknown),
      }),
      order_by: Schema.optional(Schema.Unknown),
      primary_key: Schema.optional(Schema.Unknown),
      partition_by: Schema.optional(Schema.Unknown),
      settings: Schema.optional(
        Schema.Struct({
          changes: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              value: Schema.Struct({ value: Schema.Unknown }),
            }),
          ),
        }),
      ),
      ttl_table: Schema.optional(
        Schema.Struct({
          children: Schema.Array(
            Schema.Struct({
              mode: Schema.String,
              ttl_expr: Schema.Unknown,
              where_expr: Schema.optional(Schema.Unknown),
            }),
          ),
        }),
      ),
    }),
  }),
);

// Reads of each column. The same rows must always give the same value, or a
// correct job fails its check.
const aggregates = ["count", "sum", "min", "max"] as const;
const states = [...aggregates, "avg", "uniqExact"] as const;
const supported = [...aggregates, ...states.map((fn) => fn + "State")];
type Aggregate = (typeof states)[number];
// day is the time zone of toDate(column, 'zone'), or true for toDate(column).
type Key = { name: string; column: string; day?: true | string };
type Value = {
  name: string;
  fn: Aggregate;
  state: boolean;
  column?: string;
  // count(*) instead of count().
  star?: true;
};
// The WHERE as a tree, and the columns that it reads.
type Filter = { where: unknown; columns: string[] };
export type ViewShape = { keys: Key[]; values: Value[]; filter?: Filter };

// Names that are values in SQL. A check would compare the value with itself.
const value = /^(null|true|false|nan|inf(inity)?)$/i;
// A line break must be escaped, because indenting the query would change it.
const ticks = (name: string) =>
  "`" +
  unmarked(
    name
      .replaceAll("\\", "\\\\")
      .replaceAll("`", "\\`")
      .replaceAll("\n", "\\n"),
  ) +
  "`";
// Without quotes, a name such as true or infinity is a value, and one such as
// from can start a clause. Ask the parser, because a check that compares a
// value with itself always passes. Servers can read more names as values.
export const quoter = Effect.fn("Backfill.quoter")(function* (
  names: Iterable<string>,
) {
  const plain = new Set<string>();
  for (const name of new Set(names)) {
    if (!/^[A-Za-z_]\w*$/.test(name) || value.test(name)) continue;
    const use = (n: string) =>
      parseExact(
        `SELECT ${n}, sum(${n}) FROM t WHERE ${n} >= {from:UInt64} AND ${n} < {to:UInt64} GROUP BY ${n}, ${n} HAVING sum(${n}) != 0`,
      );
    const trees = yield* Effect.option(
      Effect.all([use(name), use(ticks(name))]),
    );
    if (trees._tag === "Some" && isDeepStrictEqual(...trees.value))
      plain.add(name);
  }
  return (name: string) => (plain.has(name) ? name : ticks(name));
});
// A key as the queries on the source write it.
const keyOf = ({ column, day }: Key, quote: (name: string) => string) =>
  day === undefined ? quote(column) : dayOf(quote(column), day);
const identifiers = (node: unknown): string[] => {
  if (isIdentifier(node)) return [node.name];
  return node && typeof node === "object"
    ? Object.values(node).flatMap(identifiers)
    : [];
};
// Whether an expression reads a column, or a part of it such as total.null.
const reads = (node: unknown) => {
  const names = identifiers(node);
  return (column: string) =>
    names.some((n) => n === column || n.startsWith(column + "."));
};
const unsigned = /^UInt(8|16|32|64)$/;
const bare = (type: string) =>
  /^LowCardinality\((.*)\)$/s.exec(type)?.[1] ?? type;

// Types whose values compare exactly. Others can hold floats, as Point does, or
// have no fixed order, as Map does.
const exact =
  /^(U?Int(8|16|32|64|128|256)|Decimal|Bool|String|FixedString|UUID|IPv[46]|Date(32)?|DateTime(64)?|Enum(8|16)|Nullable|LowCardinality|Array|Tuple)$/;
const inexact = (type: string) =>
  // An enum can have a label called Float, and a tuple a field called it's.
  !(
    type
      .replace(/`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.|'')*'/gs, "")
      .replace(/([(,] ?)\w+ (?=[A-Z])/g, "$1")
      .match(/[A-Za-z_]\w*/g) ?? []
  ).every((word) => exact.test(word));
// Whether an integer key keeps its value in another type.
const widens = (from: string, to: string) => {
  const integer = (type: string) => /^(U?)Int(\d+)$/.exec(type);
  const [a, b] = [integer(from), integer(to)];
  return Boolean(a && b && (a[1] || !b[1]) && Number(a[2]) < Number(b[2]));
};

// Types that hold every count.
const holdsCount =
  /^(UInt64|U?Int(128|256)|Nullable\((UInt64|U?Int(128|256))\))$/;

// What sum returns, or undefined for a type whose sum is not exact.
export function sumType(type: string): string | undefined {
  const inner = /^Nullable\((.*)\)$/s.exec(bare(type))?.[1];
  if (inner !== undefined) {
    const sum = sumType(inner);
    return sum && "Nullable(" + sum + ")";
  }
  const plainType = bare(type);
  if (/^(UInt(8|16|32|64)|Bool)$/.test(plainType)) return "UInt64";
  if (/^Int(8|16|32|64)$/.test(plainType)) return "Int64";
  if (/^U?Int(128|256)$/.test(plainType)) return plainType;
  const decimal = /^Decimal\((\d+), ?(\d+)\)$/.exec(plainType);
  if (decimal)
    return (
      "Decimal(" + (Number(decimal[1]) > 38 ? 76 : 38) + ", " + decimal[2] + ")"
    );
  return undefined;
}

// How two results of a function combine into one.
const mergeOf = (fn: Aggregate) => (fn === "count" ? "sum" : fn);
// Equal sets of values can have different bytes, depending on their order.
const isSet = ({ fn }: Value) => fn === "uniqExact";

const isZone = Schema.is(
  Schema.Struct({
    type: Schema.Literal("Literal"),
    value: Schema.Struct({
      field_type: Schema.Literal("String"),
      value: timeZone,
    }),
  }),
);
const readExpression = (sql: string) =>
  Effect.map(Effect.option(parseExact("SELECT " + sql)), (ast) =>
    ast._tag === "Some" && isSelection(ast.value)
      ? ast.value.list_of_selects.children[0].select.children[0]
      : undefined,
  );

// Read the query of a view that selects plain keys and supported aggregates
// from one table. A definition that `create` has already checked needs only the
// names of the columns.
export const readView = Effect.fn("Backfill.readView")(function* (
  view: string,
  sql: string,
  source: Snapshot[number],
  typed = true,
) {
  const refuse = (reason: string) =>
    fault(view, "Cannot create a backfill for this view. " + reason);
  const shape =
    "Use a query with only SELECT, FROM one table, WHERE and GROUP BY columns. Write the job yourself for anything else.";
  const ast = yield* parseExact(sql).pipe(Effect.mapError(() => refuse(shape)));
  if (!selectQuery(ast)) return yield* refuse(shape);
  const query = ast.list_of_selects.children[0];
  const types = new Map(source.columns.map(([name, type]) => [name, type]));
  const keys: Key[] = [];
  const values: Value[] = [];
  const written: string[] = [];
  for (const item of query.select.children) {
    if (isIdentifier(item)) {
      const { name: column, alias } = item;
      if (!types.has(column))
        return yield* refuse(`${source.name} has no column ${column}.`);
      if (alias !== undefined && alias !== column && types.has(alias))
        return yield* refuse(
          `${alias} is another column of ${source.name}, so the alias is ambiguous.`,
        );
      keys.push({ name: alias ?? column, column });
      written.push(
        ticks(column) + (alias === undefined ? "" : " AS " + ticks(alias)),
      );
      continue;
    }
    if (!isCall(item))
      return yield* refuse("Select only columns and aggregates.");
    const { alias, ...unnamed } = item;
    const grouped =
      alias !== undefined &&
      query.group_by.children.some((g) => isIdentifier(g) && g.name === alias);
    if (
      item.name === "toDate" ||
      grouped ||
      query.group_by.children.some((g) => isDeepStrictEqual(g, unnamed))
    ) {
      const label = alias ?? show(item);
      if (item.name !== "toDate")
        return yield* refuse(
          `The key ${label} uses ${item.name}. Supported keys are columns and toDate of a DateTime column.`,
        );
      if (alias === undefined)
        return yield* refuse("Name the result of toDate with AS.");
      const [time, zone, ...more] = item.arguments.children ?? [];
      if (
        !isIdentifier(time) ||
        !types.has(time.name) ||
        more.length ||
        (zone !== undefined && !isZone(zone))
      )
        return yield* refuse(
          `The key ${label} must use toDate of one column of ${source.name}, with or without the name of a time zone.`,
        );
      const type = types.get(time.name)!;
      if (typed && withoutNull(type) === "Date")
        return yield* refuse(
          `${time.name} is already a Date. Use the column itself.`,
        );
      if (typed && dayType(type) === undefined)
        return yield* refuse(
          `The key ${label} uses toDate of ${time.name}, which has type ${type}. Supported is toDate of a DateTime.` +
            (/^(DateTime64|Date32)\b/.test(withoutNull(type))
              ? " Other types can hold times outside the years 1970 to 2149, which toDate turns into another day."
              : ""),
        );
      if (types.has(alias))
        return yield* refuse(
          `${alias} is also a column of ${source.name}, so the alias is ambiguous.`,
        );
      const key: Key = {
        name: alias,
        column: time.name,
        day: zone === undefined ? true : zone.value.value,
      };
      keys.push(key);
      written.push(keyOf(key, ticks) + " AS " + ticks(alias));
      continue;
    }
    const state = item.name.endsWith("State");
    const base = state ? item.name.slice(0, -"State".length) : item.name;
    // ClickHouse reads SUM as sum and SUMState as sumState, but it has only one
    // spelling of State and uniqExact.
    const fn = (state ? states : aggregates).find(
      (a) => a === (a === "uniqExact" ? base : base.toLowerCase()),
    );
    if (item.name === "uniqState")
      return yield* refuse(
        `${alias ?? "A column"} uses uniqState. A large uniq state keeps only a sample of its values, so Clickbox cannot prove that a copy is right. Write the job yourself. A new table can use uniqExact instead, but an existing column cannot change to it.`,
      );
    if (!fn)
      return yield* refuse(
        `${alias ?? "A column"} uses ${item.name}. Supported are ${supported.join(", ")}.`,
      );
    if (alias === undefined)
      return yield* refuse(`Name the result of ${item.name} with AS.`);
    const args = item.arguments.children ?? [];
    const [arg] = args;
    if (fn === "count") {
      if (args.length && !(args.length === 1 && isAsterisk(arg)))
        return yield* refuse(
          `${alias} must use ${item.name}() without a column.`,
        );
      values.push({
        name: alias,
        fn,
        state,
        ...(args.length ? { star: true } : {}),
      });
      written.push(
        item.name + "(" + (args.length ? "*" : "") + ") AS " + ticks(alias),
      );
      continue;
    }
    if (args.length !== 1 || !isIdentifier(arg) || !types.has(arg.name))
      return yield* refuse(
        `${alias} must use ${item.name} of one column of ${source.name}.`,
      );
    values.push({ name: alias, fn, state, column: arg.name });
    written.push(item.name + "(" + ticks(arg.name) + ") AS " + ticks(alias));
  }
  // The check selects sum(v) without a name, which would clash with a column
  // that is called sum(v).
  const call = [...keys, ...values]
    .flatMap((o) => [o.name, o.column ?? ""])
    .find((n) => n.includes("("));
  if (call !== undefined)
    return yield* refuse(`The name ${call} looks like a function call.`);
  const expression = (key: Key) => keyOf(key, ticks);
  // Without every key, two groups write rows that look the same.
  const grouped: (Key | undefined)[] = [];
  const groups: string[] = [];
  for (const group of query.group_by.children) {
    if (isIdentifier(group)) {
      grouped.push(
        keys.find((k) => k.name === group.name) ??
          keys.find((k) => k.day === undefined && k.column === group.name),
      );
      groups.push(ticks(group.name));
      continue;
    }
    if (!isCall(group)) return yield* refuse(shape);
    let found: Key | undefined;
    for (const key of keys)
      if (
        key.day !== undefined &&
        isDeepStrictEqual(group, yield* readExpression(expression(key)))
      )
        found = key;
    grouped.push(found);
    groups.push(found ? expression(found) : "");
  }
  if (
    !keys.length ||
    !values.length ||
    grouped.includes(undefined) ||
    new Set(grouped).size !== keys.length ||
    new Set(keys.map(expression)).size !== keys.length
  )
    return yield* refuse(
      "Select every GROUP BY column once, and at least one aggregate.",
    );
  const clash = values.find((v) =>
    keys.some((k) => k.column === v.name && k.name !== v.name),
  );
  if (clash)
    return yield* refuse(
      `${clash.name} is also a key of ${source.name}, so the alias is ambiguous.`,
    );
  const where = whereOf(ast);
  const filter =
    where === undefined
      ? undefined
      : // `checkFilterColumns` checks the types.
        yield* readFilter(where, ticks, refuse);
  // Settings and versions decide whether WHERE means the alias or the column.
  const meant = filter?.columns.find((c) =>
    [...keys, ...values].some(
      (o) =>
        o.name === c &&
        !("fn" in o ? false : o.day === undefined && o.column === c),
    ),
  );
  if (meant !== undefined)
    return yield* refuse(
      `The filter uses ${meant}, which is also an alias in the view.`,
    );
  // Compare the whole tree, so that no other clause goes unnoticed.
  const expected = yield* parseExact(
    `SELECT ${written.join(", ")} FROM ${ticks(source.name)}${filter ? " WHERE " + filter.sql : ""} GROUP BY ${groups.join(", ")}`,
  ).pipe(Effect.mapError(() => refuse(shape)));
  if (!isDeepStrictEqual(ast, expected)) return yield* refuse(shape);
  return {
    keys,
    values,
    ...(filter ? { filter: { where, columns: filter.columns } } : {}),
  } satisfies ViewShape;
});

const columnList = Schema.is(
  Schema.Struct({
    columns_list: Schema.Struct({
      columns: Schema.Struct({
        children: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            default_specifier: Schema.optional(Schema.String),
            default_expression: Schema.optional(Schema.Unknown),
            ttl: Schema.optional(Schema.Unknown),
          }),
        ),
      }),
    }),
  }),
);
const named = Schema.Struct({ name: Schema.String });
const alteration = Schema.is(
  Schema.Struct({
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          col_decl: Schema.optional(
            Schema.Struct({
              name: Schema.String,
              default_specifier: Schema.optional(Schema.String),
            }),
          ),
          column: Schema.optional(named),
          rename_to: Schema.optional(named),
          if_not_exists: Schema.optional(Schema.Boolean),
        }),
      ]),
    }),
  }),
);
// Columns that ClickHouse does not store.
const virtual = /^(ALIAS|EPHEMERAL)$/;
// A sorting key with ASC or DESC.
const isDirected = Schema.is(
  Schema.Struct({
    type: Schema.Literal("StorageOrderByElement"),
    children: Schema.Tuple([Schema.Unknown]),
  }),
);
const undirected = (node: unknown) =>
  isDirected(node) ? node.children[0] : node;
const isLiteral = Schema.is(
  Schema.Struct({
    type: Schema.Literal("Literal"),
    value: Schema.Struct({
      field_type: Schema.optional(Schema.String),
      value: Schema.optional(Schema.Unknown),
    }),
  }),
);

// An expression as SQL, for a message.
const operators: Record<string, string> = {
  plus: "+",
  minus: "-",
  multiply: "*",
  divide: "/",
  modulo: "%",
  equals: "=",
  notEquals: "!=",
  less: "<",
  greater: ">",
  lessOrEquals: "<=",
  greaterOrEquals: ">=",
};
const show = (node: unknown, nested = false): string => {
  if (isIdentifier(node)) return node.name;
  if (isLiteral(node)) {
    const { field_type: kind, value } = node.value;
    if (kind === "String") return `'${String(value)}'`;
    return typeof value === "object" ? (kind ?? "…") : String(value);
  }
  if (!isCall(node)) return "…";
  const args = node.arguments.children ?? [];
  const operator = operators[node.name];
  if (!operator || args.length !== 2)
    return `${node.name}(${args.map((a) => show(a)).join(", ")})`;
  const text = args.map((a) => show(a, true)).join(` ${operator} `);
  return nested ? `(${text})` : text;
};

// The few expressions that Clickbox accepts in keys and computed columns. Their
// result does not depend on settings, the time zone of the session or the
// version of the server. Everything else is refused, because many functions do,
// for example toString of a Bool, or toDateTime of a text without a year.
type TypeOf = (column: string) => string | undefined;
const integer = /^U?Int\d+$/;
const partOfDate = /^to(YYYYMM|YYYYMMDD|Year|Quarter|Month)$/;
const startOfDate =
  /^to(Date|Monday|StartOfWeek|StartOfMonth|StartOfQuarter|StartOfYear)$/;
const startOfTime = /^toStartOf(Day|Hour)$/;
const arithmetic = /^(plus|minus|multiply|intDiv|modulo)$/;
const hash = /^(cityHash64|sipHash64)$/;
const hashable =
  /^(U?Int\d+|String|FixedString\(\d+\)|UUID|Date|DateTime(\('[^']*'\))?)$/;
// The type of toDate of a time, or undefined for any other type.
const dayType = (type: string) =>
  /^DateTime(\('[^']*'\))?$/.test(withoutNull(type))
    ? bare(type).startsWith("Nullable(")
      ? "Nullable(Date)"
      : "Date"
    : undefined;
const withoutNull = (type: string) =>
  /^Nullable\((.*)\)$/s.exec(bare(type))?.[1] ?? bare(type);
// The type of such an expression, or undefined for any other one. ClickHouse
// computes the keys of a table in the time zone of the server. A column that it
// computes in a query needs a time zone in its type.
const steadyType = (
  node: unknown,
  typeOf: TypeOf,
  inKey: boolean,
): string | undefined => {
  if (isIdentifier(node)) {
    const type = typeOf(node.name);
    return type && withoutNull(type);
  }
  if (isLiteral(node))
    return integer.test(node.value.field_type ?? "") ? "Int64" : undefined;
  if (!isCall(node)) return undefined;
  const types = (node.arguments.children ?? []).map((n) =>
    steadyType(n, typeOf, inKey),
  );
  const [type] = types;
  if (type === undefined || types.includes(undefined)) return undefined;
  if (hash.test(node.name))
    return types.every((t) => hashable.test(t!)) ? "UInt64" : undefined;
  if (arithmetic.test(node.name))
    return types.every((t) => integer.test(t!)) ? "Int64" : undefined;
  const time = type.startsWith("DateTime('") || (inKey && type === "DateTime");
  if (types.length !== 1 || !(time || type === "Date")) return undefined;
  if (partOfDate.test(node.name)) return "UInt32";
  if (startOfDate.test(node.name)) return "Date";
  return time && startOfTime.test(node.name) ? type : undefined;
};
// Each part of a sorting or partition key.
const partsOf = (key: unknown): unknown[] => {
  const node = undirected(key);
  return isCall(node) && node.name === "tuple"
    ? (node.arguments.children ?? []).map(undirected)
    : [node];
};
// The first part that is not such an expression.
const unsteadyPart = (key: unknown, typeOf: TypeOf) =>
  partsOf(key).find((n) => steadyType(n, typeOf, true) === undefined);
// A date or time of a key, with or without an interval.
const steadyExpiry = (node: unknown, typeOf: TypeOf): boolean => {
  if (isCall(node) && node.name === "plus") {
    const [date, interval, ...more] = node.arguments.children ?? [];
    const amount = isCall(interval) ? interval.arguments.children : undefined;
    return (
      !more.length &&
      isCall(interval) &&
      /^toInterval(Second|Minute|Hour|Day|Week|Month|Quarter|Year)$/.test(
        interval.name,
      ) &&
      amount?.length === 1 &&
      isLiteral(amount[0]) &&
      steadyExpiry(date, typeOf)
    );
  }
  return /^Date(Time(\('[^']*'\))?)?$/.test(
    steadyType(node, typeOf, true) ?? "",
  );
};
// The expression of a column that ClickHouse computes. Converting it to another
// type can depend on settings, except between integers.
const steadyColumn = (node: unknown, typeOf: TypeOf, result: string) => {
  const target = withoutNull(result);
  if (isLiteral(node)) {
    const { field_type: kind = "", value } = node.value;
    if (kind === "Null") return true;
    if (kind === "Bool") return target === "Bool";
    if (integer.test(kind)) return /^(U?Int\d+$|Decimal\()/.test(target);
    // Only a full date has a year of its own.
    return target === "Date"
      ? /^\d{4}-\d\d-\d\d$/.test(String(value))
      : kind === "String" && /^(String$|FixedString\(|Enum)/.test(target);
  }
  const type = steadyType(node, typeOf, false);
  return (
    type !== undefined &&
    (type === target || (integer.test(type) && integer.test(target)))
  );
};

// The columns that every part of a table stores since its CREATE TABLE. A column
// that was added later is missing from older parts, so ClickHouse computes it.
export const originalColumns = Effect.fn("Backfill.originalColumns")(function* (
  steps: MigrationSteps,
  table: string,
) {
  // Whether each column of each table is original.
  const tables = new Map<string, Map<string, boolean>>();
  for (const step of effective(steps)) {
    if (step.kind === "dropTable") tables.delete(step.target);
    if (step.kind === "renameTable") {
      const columns = tables.get(step.target);
      tables.delete(step.target);
      if (columns) tables.set(step.to, columns);
    }
    if (step.kind === "exchangeTables") exchange(tables, step.target, step.to);
    if (
      !/^(create|addColumn|dropColumn|renameColumn|modifyColumn)$/.test(
        step.kind,
      )
    )
      continue;
    const ast = yield* Effect.option(parseExact(step.sql));
    if (step.kind === "create") {
      const columns =
        ast._tag === "Some" && columnList(ast.value)
          ? ast.value.columns_list.columns.children
          : [];
      tables.set(
        step.target,
        new Map(
          columns.map((c) => [
            c.name,
            !virtual.test(c.default_specifier ?? ""),
          ]),
        ),
      );
      continue;
    }
    const columns = tables.get(step.target);
    if (!columns) continue;
    if (ast._tag === "None" || !alteration(ast.value)) {
      columns.clear();
      continue;
    }
    const [{ col_decl, column, rename_to, if_not_exists }] =
      ast.value.command_list.children;
    // In ADD and MODIFY, column is only the place after AFTER.
    if (step.kind === "addColumn" && col_decl) {
      if (!if_not_exists || !columns.has(col_decl.name))
        columns.set(col_decl.name, false);
    } else if (col_decl) {
      if (virtual.test(col_decl.default_specifier ?? ""))
        columns.set(col_decl.name, false);
    } else if (column) {
      const original = columns.get(column.name);
      columns.delete(column.name);
      if (rename_to && original !== undefined)
        columns.set(rename_to.name, original);
      // DROP COLUMN a also drops a.b.
      const under = [...columns.keys()].filter((n) =>
        n.startsWith(column.name + "."),
      );
      for (const name of under) {
        columns.delete(name);
        if (rename_to)
          columns.set(rename_to.name + name.slice(column.name.length), false);
      }
    }
  }
  return new Set(
    [...(tables.get(table) ?? [])].flatMap(([name, original]) =>
      original ? [name] : [],
    ),
  );
});

const cannotCreate = "Cannot create a backfill for this view.";

// ClickHouse computes an ALIAS on every read. It does the same for a DEFAULT or
// MATERIALIZED column in rows that are older than the column. One like rand()
// can then give the check another value than the insert, and hide a wrong row.
export const checkStored = Effect.fn("Backfill.checkStored")(function* (
  view: string,
  names: readonly string[],
  source: Snapshot[number],
  original: ReadonlySet<string>,
  problem = cannotCreate,
) {
  const refuse = (reason: string) => fault(view, problem + " " + reason);
  const table = yield* parseExact(source.sql).pipe(
    Effect.mapError(() => refuse(`Cannot read ${source.name}.`)),
  );
  if (!columnList(table)) return yield* refuse(`Cannot read ${source.name}.`);
  const columns = new Map(
    table.columns_list.columns.children.map((c) => [c.name, c]),
  );
  const types = new Map(source.columns.map(([name, type]) => [name, type]));
  const fixed = (name: string): boolean => {
    const column = columns.get(name);
    if (!column?.default_specifier) return true;
    if (column.default_specifier !== "ALIAS" && original.has(name)) return true;
    return (
      column.default_specifier !== "EPHEMERAL" &&
      steadyColumn(
        column.default_expression,
        (n) => (columns.has(n) && fixed(n) ? types.get(n) : undefined),
        types.get(name) ?? "unknown",
      )
    );
  };
  for (const column of names)
    if (!fixed(column))
      return yield* refuse(
        columns.get(column)!.default_specifier === "ALIAS"
          ? `${column} is an ALIAS column of ${source.name}. ClickHouse computes it on every read, and Clickbox cannot tell that its expression ${show(columns.get(column)!.default_expression)} always gives the same value. Write the job yourself.`
          : `${column} was added to ${source.name} or redefined after the table was created. ClickHouse computes it on every read of older rows, and its ${columns.get(column)!.default_specifier} expression ${show(columns.get(column)!.default_expression)} is not one that Clickbox knows to give the same value each time. Write the job yourself.`,
      );
});

/**
 * Check the filter against the columns of its source. `create` does this, and
 * so does every run: someone can change the source and the stored definitions
 * together, so that they agree but the filter can find other rows.
 */
export const checkFilterColumns = Effect.fn("Backfill.checkFilterColumns")(
  function* (
    name: string,
    where: unknown,
    source: Snapshot[number],
    steps: MigrationSteps,
    problem = cannotCreate,
  ) {
    const { columns } = yield* readFilter(
      where,
      ticks,
      (reason) => fault(name, problem + " " + reason),
      new Map(source.columns),
    );
    const original = yield* originalColumns(steps, source.name);
    yield* checkStored(name, columns, source, original, problem);
  },
);

// Whether the destination stores what the view returns, and merges it into the
// right totals.
export const checkDestination = Effect.fn("Backfill.checkDestination")(
  function* (
    view: string,
    { keys, values }: ViewShape,
    source: Snapshot[number],
    destination: Snapshot[number],
  ) {
    const refuse = (reason: string) =>
      fault(view, "Cannot create a backfill for this view. " + reason);
    const from = new Map(source.columns.map(([name, type]) => [name, type]));
    const to = new Map(destination.columns.map(([name, type]) => [name, type]));
    const outputs = [...keys, ...values];
    if (
      to.size !== outputs.length ||
      new Set(outputs.map((o) => o.name)).size !== outputs.length ||
      !outputs.every((o) => to.has(o.name))
    )
      return yield* refuse(
        `The columns of ${destination.name} must be exactly the columns that the view returns.`,
      );
    for (const { name, column, day } of keys) {
      const type =
        day === undefined ? from.get(column)! : dayType(from.get(column)!)!;
      if (inexact(type))
        return yield* refuse(
          `The key ${column} has type ${type}, which cannot be compared exactly.`,
        );
      const stored = to.get(name)!;
      if (bare(type) !== bare(stored) && !widens(bare(type), bare(stored)))
        return yield* refuse(
          `The key ${name} has type ${stored} in ${destination.name}, but ${type} in ${day === undefined ? source.name : "the view"}.`,
        );
    }
    const aggregating = destination.engine === "AggregatingMergeTree";
    for (const { name, fn, state, column } of values) {
      const type = column === undefined ? "" : from.get(column)!;
      // The order of the rows decides a float sum, and max of 0.0 and -0.0.
      if (column !== undefined && inexact(type))
        return yield* refuse(
          `${name} uses ${fn} of ${column}, which has type ${type}. The same rows can give different results.`,
        );
      if ((fn === "sum" || fn === "avg") && !sumType(type))
        return yield* refuse(
          `${name} uses ${fn} of ${column}, which has type ${type}. Only integers and decimals are supported.`,
        );
      if (state && !aggregating)
        return yield* refuse(
          `${name} is an aggregate state, and ${destination.name} uses ${destination.engine}. Only AggregatingMergeTree is supported for states.`,
        );
      const stored = to.get(name)!;
      const total = aggregating
        ? /^SimpleAggregateFunction\(sum, (.*)\)$/.exec(stored)?.[1]
        : stored;
      if (fn === "count" && !state && holdsCount.test(total ?? "")) continue;
      const result = state
        ? `AggregateFunction(${fn}${type && ", " + plainDeep(type)})`
        : fn === "count"
          ? "UInt64"
          : fn === "sum"
            ? sumType(type)!
            : plainDeep(type);
      const merge = mergeOf(fn);
      const expected =
        state || !aggregating
          ? result
          : `SimpleAggregateFunction(${merge}, ${result})`;
      const plainType = state
        ? stateType(stored)
        : fn !== "min" && fn !== "max"
          ? stored // SummingMergeTree adds up plain numbers only.
          : plainDeep(stored);
      if (plainType !== expected)
        return yield* refuse(
          `${name} must have type ${expected} in ${destination.name}, not ${stored}. ` +
            (/^(Simple)?AggregateFunction\(/.test(stored)
              ? "The column would not merge what the view returns."
              : aggregating
                ? "AggregatingMergeTree keeps only one value of a column with another type."
                : "ClickHouse can change a value that does not fit without an error."),
        );
    }
    const table = yield* parseExact(destination.sql).pipe(
      Effect.mapError(() => refuse(`Cannot read ${destination.name}.`)),
    );
    if (!columnList(table))
      return yield* refuse(`Cannot read ${destination.name}.`);
    for (const { name, default_specifier: kind } of table.columns_list.columns
      .children)
      if (kind && kind !== "DEFAULT")
        return yield* refuse(
          `${name} is ${kind} in ${destination.name}, so a backfill cannot fill it.`,
        );
    if (!storage(table))
      return yield* refuse(`Cannot read ${destination.name}.`);
    if (destination.engine === "Memory") {
      const limit = table.storage.settings?.changes.find(
        (s) =>
          /^max_(rows|bytes)_to_keep$/.test(s.name) &&
          Number(s.value.value) !== 0,
      );
      if (limit)
        return yield* refuse(
          `${destination.name} has the setting ${limit.name}, so ClickHouse deletes older rows and the final check fails. Remove that setting or use a MergeTree table.`,
        );
      return;
    }
    if (
      table.columns_list.columns.children.some((c) => c.ttl !== undefined) ||
      table.storage.ttl_table?.children.some((t) => t.mode === "GROUP_BY")
    )
      return yield* refuse(
        `${destination.name} has a TTL that changes values instead of deleting rows, so the results can change after the check. Use a TTL that deletes whole rows.`,
      );
    if (destination.engine === "MergeTree") return;
    if (!aggregating && destination.engine !== "SummingMergeTree")
      return yield* refuse(
        `${destination.name} uses ${destination.engine}. Supported are MergeTree, SummingMergeTree, AggregatingMergeTree and Memory.`,
      );
    const { engine, order_by, primary_key, partition_by, ttl_table, settings } =
      table.storage;
    const sorting = undirected(order_by ?? primary_key);
    // toDate(ts) in ORDER BY does not keep the values of ts apart.
    const tuple = isCall(sorting) && sorting.name === "tuple";
    const sorted = new Set(
      (tuple ? (sorting.arguments.children ?? []) : [sorting]).flatMap(
        (item) => {
          const c = undirected(item);
          return isIdentifier(c) ? [c.name] : [];
        },
      ),
    );
    for (const { name } of keys)
      if (!sorted.has(name))
        return yield* refuse(
          `${destination.name} uses ${destination.engine}, which merges rows with the same ORDER BY. Add the key ${name} to ORDER BY.`,
        );
    // Until rows merge, a group can have several. A TTL that treats them
    // differently can turn the right total into a wrong one.
    const key = (name: string) =>
      keys.some((k) => k.name === name) ? to.get(name) : undefined;
    const expiry = (ttl_table?.children ?? [])
      .map((t) => t.ttl_expr)
      .filter((e) => e !== undefined);
    const where = ttl_table?.children.find((t) => t.where_expr !== undefined);
    const expires = expiry.find((e) => !steadyExpiry(e, key));
    if (where || expires !== undefined)
      return yield* refuse(
        `${destination.name} has the TTL ${where ? "DELETE WHERE " + show(where.where_expr) : show(expires)}, which can treat rows of one group differently, so merging can change the totals. Use a key that is a date, with or without an interval, such as day + INTERVAL 1 YEAR. Otherwise write the job yourself.`,
      );
    const fixed = reads([sorting, partition_by]);
    // With this setting, a row expires only together with the rest of its part.
    if (
      ttl_table &&
      settings?.changes.some(
        (s) => s.name === "ttl_only_drop_parts" && Number(s.value.value) !== 0,
      )
    )
      return yield* refuse(
        `${destination.name} has a TTL and ttl_only_drop_parts, which can delete only some rows of one group, so the totals can change. Turn that setting off.`,
      );
    const listed = identifiers(engine.arguments);
    for (const { name, fn } of values) {
      if (!aggregating && (fn === "min" || fn === "max"))
        return yield* refuse(
          `${destination.name} uses SummingMergeTree, which would add up the ${fn} values in ${name}.`,
        );
      if (fixed(name))
        return yield* refuse(
          `${destination.name} uses ${destination.engine}, which does not merge ${name}. Remove it from ORDER BY and PARTITION BY.`,
        );
      if (!aggregating && listed.length && !listed.includes(name))
        return yield* refuse(
          `${destination.name} uses SummingMergeTree, which does not add up ${name}. Add it to the columns in SummingMergeTree(…).`,
        );
    }
    const apart = [sorting, partition_by]
      .filter((e) => e !== undefined)
      .map((e) => unsteadyPart(e, key))
      .find((e) => e !== undefined);
    if (apart !== undefined)
      return yield* refuse(
        `${destination.name} has ${show(apart)} in ORDER BY or PARTITION BY, which may keep rows of one group apart. Use only the keys, toYYYYMM and similar functions of a date, and whole-number arithmetic such as id % 16. Otherwise write the job yourself.`,
      );
    // ClickHouse deletes a row of zeros on its own, unless a sum is Nullable.
    // Then it may keep the row, and nothing tells the two outcomes apart.
    const empty = values.find((v) => to.get(v.name)!.startsWith("Nullable("));
    if (!aggregating && empty && values.every((v) => v.fn !== "count"))
      return yield* refuse(
        `${destination.name} uses SummingMergeTree, which can delete a group whose sums are all zero or NULL. ${empty.name} is Nullable, so add count() to the view to make every group visible.`,
      );
  },
);

const block = (indent: string, lines: readonly string[]) =>
  lines.map((line) => indent + line.replaceAll("\n", "\n" + indent)).join("\n");
const list = (items: readonly string[]) => items.join(", ");
export function render(
  { keys, values }: ViewShape,
  source: string,
  destination: Snapshot[number],
  // The range on a key of the source, or on its copy in the destination.
  filter: (key: string) => string,
  range: Key,
  quote: (name: string) => string,
  // The WHERE of the view. Only the source has its columns.
  only?: string,
) {
  const call = (fn: string, column?: string) =>
    fn + "(" + (column === undefined ? "" : quote(column)) + ")";
  const expression = ({ fn, state, column }: Value) =>
    call(state ? fn + "State" : fn, column);
  const groups = list(keys.map((k) => keyOf(k, quote)));
  const names = keys.map((k) => quote(k.name));
  // An average hides rows that were added twice. The bytes of its state hold
  // the sum and the count.
  const results = values.map((v) =>
    isSet(v)
      ? call(v.fn, v.column)
      : v.state
        ? "hex(" + expression(v) + ")"
        : expression(v),
  );
  const query = (
    selected: readonly string[],
    having: readonly string[] = [],
    named = false,
  ) => [
    "SELECT " +
      list([
        ...keys.map((k) =>
          named && k.day !== undefined
            ? keyOf(k, quote) + " AS " + quote(k.name)
            : keyOf(k, quote),
        ),
        ...selected,
      ]),
    "FROM " + source,
    "WHERE " + filtered(filter(keyOf(range, quote)), only),
    "GROUP BY " + groups,
    ...having,
  ];
  // These engines may keep several rows of a group until they merge them.
  const summing = destination.engine === "SummingMergeTree";
  const merges = summing || destination.engine === "AggregatingMergeTree";
  // SummingMergeTree also removes a row whose sums are all zero. A count is
  // never zero.
  const drops = summing && values.every((v) => v.fn !== "count");
  const nonzero = (sums: readonly string[]) =>
    drops ? ["HAVING " + sums.map((s) => s + " != 0").join(" OR ")] : [];
  const totals = values.map((v) =>
    isSet(v)
      ? call(v.fn + "Merge", v.name)
      : v.state
        ? "hex(" + call(v.fn + "MergeState", v.name) + ")"
        : merges
          ? call(mergeOf(v.fn), v.name)
          : quote(v.name),
  );
  const expected = query(results, nonzero(results));
  const stored = (
    selected: readonly string[],
    having: readonly string[] = [],
  ) => [
    "SELECT " + list([...names, ...selected]),
    "FROM " + destination.name,
    "WHERE " + filter(range.name),
    ...(merges ? ["GROUP BY " + list(names), ...having] : []),
  ];
  const actual = stored(totals, nonzero(totals));
  const except = (
    comment: string,
    left: readonly string[],
    right: readonly string[],
  ) =>
    block("  ", [
      "-- " + comment,
      ...(drops
        ? ["-- HAVING skips groups that SummingMergeTree removes as empty"]
        : []),
      ...left,
      "EXCEPT ALL",
      ...right,
    ]);
  // Merge both sets. If the merged set is as large as each of them, all three
  // are equal: it holds the values of both.
  const sets = values.filter(isSet);
  const merged = list(
    keys.map((k) => quote(k.day === undefined ? k.column : k.name)),
  );
  const same = [
    ") AND NOT EXISTS (",
    block("  ", [
      `-- Groups in which ${list(sets.map((v) => quote(v.name)))} holds other values than ${source}`,
      "SELECT " + merged,
      "FROM (",
      block("  ", [
        ...query(
          sets.map((v) => expression(v) + " AS " + quote(v.name)),
          [],
          true,
        ),
        "UNION ALL",
        ...stored(sets.map((v) => call(v.fn + "MergeState", v.name))),
      ]),
      ")",
      "GROUP BY " + merged,
      "HAVING " +
        sets
          .map(
            (v) =>
              `${call(v.fn + "Merge", v.name)} != max(finalizeAggregation(${quote(v.name)}))`,
          )
          .join("\n  OR "),
    ]),
  ];
  return {
    sql: [
      `INSERT INTO ${destination.name} (${list([...names, ...values.map((v) => quote(v.name))])})`,
      ...query(values.map(expression)),
    ].join("\n"),
    verify: [
      "SELECT NOT EXISTS (",
      except(
        `Groups of ${source} that are missing or different in ${destination.name}`,
        expected,
        actual,
      ),
      ") AND NOT EXISTS (",
      ...(merges && !summing && values.every((v) => v.fn !== "count")
        ? [
            "  -- Missing or duplicated rows that leave the merged result unchanged are not detected.",
            "  -- Add count() to the view to compare the number of source rows too.",
          ]
        : []),
      except(
        `Rows of ${destination.name} that ${source} does not explain`,
        actual,
        expected,
      ),
      ...(sets.length ? same : []),
      ") AS ok",
    ].join("\n"),
  };
}

// One key and count(), written exactly like that. These files keep the text of the first release.
function renderCount(
  key: string,
  alias: string,
  source: string,
  destination: string,
  filter: string,
  columns: boolean,
) {
  const query = `SELECT ${key}, count() AS ${alias} FROM ${source} WHERE ${filter} GROUP BY ${key}`;
  const check = `SELECT ${key}, ${alias} FROM ${destination} WHERE ${filter}`;
  return {
    sql: `INSERT INTO ${destination}${columns ? ` (${key}, ${alias})` : ""} ${query}`,
    verify: `SELECT NOT EXISTS (${query} EXCEPT ALL ${check}) AND NOT EXISTS (${check} EXCEPT ALL ${query}) AS ok`,
  };
}

const quoterOf = ({ keys, values, filter }: ViewShape) =>
  quoter([
    ...[...keys, ...values].flatMap((o) =>
      o.column === undefined ? [o.name] : [o.name, o.column],
    ),
    ...(filter?.columns ?? []),
  ]);
const filterOf = Effect.fn("Backfill.filterOf")(function* (
  view: string,
  { filter }: ViewShape,
  quote: (name: string) => string,
) {
  return (
    filter &&
    (yield* readFilter(filter.where, quote, (reason) => fault(view, reason)))
      .sql
  );
});

export const unchecked = (name: string) =>
  fault(
    name,
    `Only clickbox backfill create can write a job with "filter", and it also writes "version" and "checked". Delete backfills/${name} and create the job again.`,
  );
/**
 * Check a job for a view with WHERE. Its filter is in three files and in the
 * definition of the view, and all must agree. So write the files again from the
 * definitions and compare them. A change to what `create` writes would refuse
 * the jobs of earlier versions, so it needs another version of backfill.json.
 */
export const checkFilter = Effect.fn("Backfill.checkFilter")(function* (
  name: string,
  spec: Omit<Backfill, "checked"> | Spec,
  checked: Checked | undefined,
  sql: string,
  verify: string,
) {
  const filter = "filter" in spec ? spec.filter : undefined;
  if (!checked) {
    if (filter === undefined) return;
    return yield* unchecked(name);
  }
  const query = (yield* viewParts(checked.view).pipe(
    Effect.orElseSucceed(() => undefined),
  ))?.select;
  const tree =
    query === undefined
      ? undefined
      : yield* parseExact(query).pipe(Effect.orElseSucceed(() => undefined));
  if (filter === undefined && whereOf(tree) === undefined) return;
  const differs = fault(
    name,
    `The files of this job do not agree on the WHERE of its view. backfill.json, backfill.sql and verify.sql must stay as clickbox backfill create wrote them. Restore them. If the job has not copied anything, you can also delete backfills/${name} and create it again.`,
  );
  if (filter === undefined || !("range" in spec) || query === undefined)
    return yield* differs;
  // `loadDefinition` has compared the filter of backfill.json with backfill.sql.
  const files = yield* Effect.gen(function* () {
    const source = yield* parseExact(checked.source);
    const target = yield* parseExact(checked.destination);
    if (!columnList(source) || !storage(target)) return yield* differs;
    const shape = yield* readView(
      name,
      query,
      {
        name: spec.source,
        engine: "",
        sql: checked.source,
        columns: source.columns_list.columns.children.map((c) => [c.name, ""]),
      },
      false,
    );
    const range = shape.keys.find(
      (k) => k.column === spec.range.column && k.day === daysOf(spec.range),
    );
    if (!range) return yield* differs;
    const quote = yield* quoterOf(shape);
    const only = yield* filterOf(name, shape, quote);
    const written = render(
      shape,
      spec.source,
      {
        name: spec.destination,
        engine: merging(target.storage.engine.name),
        sql: checked.destination,
        columns: [],
      },
      (key) => bounds(spec.range.type, key),
      range,
      quote,
      only,
    );
    return (
      only !== undefined &&
      isDeepStrictEqual(
        yield* parseExact(sql),
        yield* parseExact(written.sql),
      ) &&
      isDeepStrictEqual(
        yield* parseExact(verify),
        yield* parseExact(written.verify),
      )
    );
  }).pipe(Effect.mapError(() => differs));
  if (!files) return yield* differs;
});

const temporal = ["Date", "DateTime", "DateTime('UTC')"];

// A replicated table merges and sums its rows like the plain one.
const merging = (engine: string) => engine.replace(/^Replicated/, "");
// Every group must lie in one batch, so the range column has to be a key.
export const scaffoldJob = Effect.fn("Backfill.create")(function* (
  root: string,
  name: string,
  view: string,
  lower: string | number,
  upper: string | number,
  batchSize: number,
  strategy?: string,
  concurrency?: number,
  unit?: string,
  rangeColumn?: string,
) {
  const from = Number(lower),
    to = Number(upper);
  if (!/^[a-z0-9_]+$/.test(name) || !view)
    return yield* fault(name, "Provide a name and managed --view.");
  // Migrations that wait for this job run after it.
  const all = yield* load(root);
  const waiting = all.findIndex((s) => s.requires === name);
  const history = waiting < 0 ? all : all.slice(0, waiting);
  const definition = (yield* definedViews(history)).findLast(
    (s) => s.target === view,
  );
  if (definition?.kind === "storedView")
    return yield* fault(
      view,
      "This view keeps its own rows, and a backfill can write only to a table. Create a new view with TO and backfill its table.",
    );
  if (definition?.kind !== "view")
    return yield* fault(view, "Expected a managed incremental view.");
  if (definition.refresh)
    return yield* fault(
      view,
      "A view with REFRESH reads its tables on a schedule, so it has no missing rows to fill. Expected a managed incremental view.",
    );
  const external = yield* externalSteps(root);
  yield* plainSteps([...external, ...history]);
  const shared = yield* isShared({ steps: history, external });
  const views = yield* validateDeployment(history);
  const { source, destination } = views.get(definition.path)!;
  const snapshot = yield* reconstruct(history, undefined, root);
  const plain = (name: string) => {
    const found = snapshot.find((t) => t.name === name);
    return found && { ...found, engine: merging(found.engine) };
  };
  const table = plain(source);
  const target = plain(destination);
  if (!table || !target)
    return yield* fault(view, "Expected a view between two managed tables.");
  // The whole query, because WITH can give a key another meaning.
  const whole = (yield* viewParts(definition.sql))?.select ?? "";
  const shape = yield* readView(view, whole, table);
  if (shape.filter)
    yield* checkFilterColumns(view, shape.filter.where, table, history);
  const typeOf = (column: string) =>
    table.columns.find(([c]) => c === column)![1];
  const candidates = shape.keys.filter((k) => {
    const type = typeOf(k.column);
    return k.day === undefined
      ? unsigned.test(type) || temporal.includes(type)
      : dayType(type) === "Date" && bare(type) === type;
  });
  // A name in the source can stand for two keys, ts and toDate(ts).
  const label = (k: Key) => (k.day === undefined ? k.column : k.name);
  const range =
    rangeColumn === undefined
      ? candidates[0]
      : candidates.find((k) => label(k) === rangeColumn);
  if (!range)
    return yield* fault(
      view,
      rangeColumn === undefined
        ? "Automatic backfill requires an unsigned grouping key, a Date or DateTime key, or toDate of a DateTime."
        : `Choose a --range-column that the view groups by and that is an unsigned integer, Date, DateTime or toDate of a DateTime. ${rangeColumn} is not.`,
    );
  if (rangeColumn === undefined && candidates.length > 1)
    return yield* fault(
      view,
      "Choose the column to split into batches with --range-column " +
        candidates.map(label).join(" or ") +
        ".",
    );
  const quote = yield* quoterOf(shape);
  const only = yield* filterOf(view, shape, quote);
  const reserved = [range.column, range.name].find((c) => quote(c) !== c);
  if (reserved !== undefined)
    return yield* fault(
      view,
      `Cannot split batches by ${reserved}, because SQL needs quotes around that name.`,
    );
  const key = range.column;
  const columnType = typeOf(key);
  const [first] = shape.values;
  // The first release accepted some aliases that need quotes elsewhere, such as
  // top. They are safe if its two queries read them as names.
  const plainAlias = (alias: string) =>
    Effect.gen(function* () {
      if (!/^\w+$/.test(alias) || value.test(alias)) return false;
      const use = (n: string) =>
        parseExact(
          `SELECT k, count() AS ${n} FROM t GROUP BY k EXCEPT ALL SELECT k, ${n} FROM t WHERE k < 1`,
        );
      const trees = yield* Effect.option(
        Effect.all([use(alias), use(ticks(alias))]),
      );
      return trees._tag === "Some" && isDeepStrictEqual(...trees.value);
    });
  const numeric = unsigned.test(columnType);
  // The first release wrote only these jobs without a version. Those do not run
  // in a project with replicated tables.
  const unversioned =
    !shared && numeric && !strategy && concurrency === undefined && !unit;
  const single =
    !shape.filter &&
    shape.keys.length === 1 &&
    shape.values.length === 1 &&
    first?.fn === "count" &&
    !first.star &&
    !first.state &&
    // This check compares rows, and a group there can have several until merges.
    !["AggregatingMergeTree", "SummingMergeTree"].includes(target.engine) &&
    (yield* plainAlias(first.name)) &&
    range.name === key &&
    target.columns.length === 2 &&
    target.columns[0]?.[0] === key &&
    target.columns[1]?.[0] === first.name
      ? first.name
      : undefined;
  yield* checkDestination(view, shape, table, target);
  const outputs = [...shape.keys, ...shape.values];
  yield* checkStored(
    view,
    outputs.flatMap((o) => o.column ?? []),
    table,
    yield* originalColumns(history, source),
  );
  yield* checkStored(
    view,
    outputs.map((o) => o.name),
    target,
    yield* originalColumns(history, destination),
  );
  // The checks above hold only once every change to these tables is applied.
  const last = effective(history).findLast(
    (s) =>
      s.path === definition.path ||
      (s.kind !== "insert" &&
        (s.kind === "renameTable"
          ? [s.to]
          : s.kind === "exchangeTables"
            ? [s.target, s.to]
            : [s.target]
        ).some((name) => name === source || name === destination)),
  );
  const requires = (last ?? definition).path.split("/")[0]!;
  let spec: Backfill | Spec;
  if (strategy !== "partition" && Number.isNaN(batchSize))
    return yield* fault(name, "Provide --batch-size for range batching.");
  if (single !== undefined && unversioned) {
    if (
      ![from, to, batchSize].every(Number.isSafeInteger) ||
      from < 0 ||
      to <= from ||
      batchSize <= 0 ||
      Math.ceil((to - from) / batchSize) > 10000
    )
      return yield* fault(
        name,
        "Provide a name and a bounded --from, --to, --batch-size range.",
      );
    spec = { source, destination, from, to, batchSize, requires };
  } else {
    if (strategy === "partition" && (!Number.isNaN(batchSize) || unit))
      return yield* fault(
        name,
        "Omit --batch-size and --unit for partition batching.",
      );
    if (numeric && unit)
      return yield* fault(name, "Use --unit only for temporal ranges.");
    spec = yield* decodeSpec(
      JSON.stringify({
        version: 2,
        source,
        destination,
        requires,
        strategy: strategy ?? "range",
        concurrency,
        range: numeric
          ? { column: key, type: "UInt64", from, to }
          : {
              column: key,
              type:
                columnType === "Date" || range.day !== undefined
                  ? "Date"
                  : "DateTime",
              toDate: range.day,
              from: lower,
              to: upper,
            },
        batchSize:
          strategy === "partition"
            ? undefined
            : numeric
              ? batchSize
              : { unit: unit ?? "day", count: batchSize },
        filter: only,
      }),
      name,
    );
  }
  const filter = (key: string) =>
    bounds("version" in spec ? spec.range.type : "UInt64", key);
  const { sql, verify } =
    single === undefined
      ? render(shape, source, target, filter, range, quote, only)
      : renderCount(
          key,
          single,
          source,
          destination,
          filter(key),
          "version" in spec,
        );
  if ("version" in spec) {
    const job = yield* loadDefinition(name, spec, sql, verify);
    const planned = yield* planDefinition(job, snapshot);
    if (shared) {
      yield* refuseServerQueries(job);
      yield* refuseServerDays(planned);
    }
  }
  const checked = definitionsOf({ source, destination }, view, snapshot);
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(root, "..", "backfills", name);
  if (yield* fs.exists(dir)) return yield* fault(name, "Job already exists.");
  yield* fs.makeDirectory(resolve(dir, ".."), { recursive: true });
  yield* fs.makeDirectory(dir);
  for (const [file, value] of [
    ["backfill.json", JSON.stringify({ ...spec, checked }, null, 2)],
    ["backfill.sql", sql],
    ["verify.sql", verify],
  ] as const)
    yield* fs.writeFileString(resolve(dir, file), value + "\n", { flag: "wx" });
  return { dir, sql, verify, spec };
});
