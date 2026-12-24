import {
  unclearLookups,
  dictionaryUse,
  hasLookup,
  isLookup,
  namedFunction,
  plainLookup,
} from "@clickbox/core/functions";
import { replaceParameters, withoutTerminator } from "@clickbox/core/wasm";
import {
  definition,
  hasEnum,
  queryType,
  validNames,
  wireType,
  type Fields,
} from "clickbox/sql";
import { checkEnums } from "./enums.ts";

// Writes deliberately retain the strict single-row / bulk contracts.
function node(value: unknown, type: string, ...keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    !("type" in value) ||
    value.type !== type
  )
    throw Error("Expected " + type);
  for (const key of Object.keys(value))
    if (key !== "type" && !keys.includes(key))
      throw Error("Unsupported SQL clause: " + key);
  return value as Record<string, unknown>;
}
function children(value: unknown, type = "ExpressionList"): unknown[] {
  const { children } = node(value, type, "children");
  if (!Array.isArray(children) || !children.length)
    throw Error("Empty " + type);
  return children;
}
function single(value: unknown, type?: string) {
  const list = children(value, type);
  if (list.length !== 1) throw Error("Expected a single SELECT");
  return list[0];
}
function name(value: unknown) {
  if (typeof value !== "string" || !value) throw Error("Expected SQL name");
  return value;
}
function kind(value: unknown) {
  return value && typeof value === "object" && "type" in value
    ? value.type
    : undefined;
}
function singleSelect(tree: unknown) {
  const root = node(
    tree,
    "SelectWithUnionQuery",
    "union_mode",
    "list_of_selects",
    "is_outfile_append",
    "is_outfile_truncate",
    "is_into_outfile_with_stdout",
  );
  if (
    root.is_outfile_append ||
    root.is_outfile_truncate ||
    root.is_into_outfile_with_stdout
  )
    throw Error("Unsupported output");
  return single(root.list_of_selects);
}

function parameter(params: Fields, value: unknown, projection = false) {
  const p = node(
    value,
    "QueryParameter",
    "name",
    "param_type",
    ...(projection ? ["alias"] : []),
  );
  const key = name(p.name),
    type = name(p.param_type);
  if (key === "__proto__") throw Error("Invalid parameter name");
  if (type === "Identifier" && !projection)
    throw Error("Identifier is not an INSERT value");
  if (hasEnum(definition(type)) && !projection)
    throw Error("Enum is not supported in an INSERT");
  if (params[key] && definition(params[key]).sql !== definition(type).sql)
    throw Error("Conflicting parameter " + key);
  params[key] = type;
  return type;
}

export function compileBindings(text: string, params: Fields) {
  const replacements = new Map<string, string>();
  for (const [key, name] of Object.entries(params)) {
    const target = definition(name);
    const wire = wireType(target);
    const type = queryType(target);
    if (wire !== type)
      replacements.set(key, "CAST({" + key + ":" + wire + "} AS " + type + ")");
  }
  return replaceParameters(text, replacements);
}

export function inspectQuery(
  sql: string,
  tree: unknown,
  disabled?: ReadonlySet<string>,
) {
  const params: Fields = Object.create(null);
  const text = withoutTerminator(sql);
  if (kind(tree) === "InsertQuery") {
    const insert = node(
      tree,
      "InsertQuery",
      "table",
      "columns",
      "select",
      "format",
    );
    const table = name(node(insert.table, "Identifier", "name").name);
    if (!/^[a-z_]\w*$/i.test(table))
      throw Error("Expected a simple local table name");
    if (!insert.columns) throw Error("Specify INSERT columns explicitly");
    const columns = children(insert.columns).map((c) =>
      name(node(c, "Identifier", "name").name),
    );
    if (new Set(columns).size !== columns.length)
      throw Error("Duplicate INSERT column");
    if (insert.format !== undefined) {
      if (insert.select || insert.format !== "RowBinaryWithNamesAndTypes")
        throw Error(
          "Expected FORMAT RowBinaryWithNamesAndTypes without inline data",
        );
      if (!validNames(columns) || columns.some((c) => !/^[_a-z]\w*$/i.test(c)))
        throw Error("Expected simple INSERT column names");
      return { kind: "insert" as const, table, columns, params, text };
    }
    // Only a projection of parameters can supply the single row.
    const select = node(singleSelect(insert.select), "SelectQuery", "select");
    const values = children(select.select);
    if (values.length !== columns.length)
      throw Error("Expected one SELECT parameter per INSERT column");
    const bindings = columns.map((column, i) => ({
      column,
      type: parameter(params, values[i]),
    }));
    return {
      kind: "command" as const,
      text: compileBindings(text, params),
      params,
      table,
      columns,
      bindings,
    };
  }
  if (kind(tree) !== "SelectWithUnionQuery")
    throw Error("Expected a SELECT query or typed INSERT");
  const dynamic = inspectRead(tree, params, disabled);
  if (Object.values(params).some((type) => hasEnum(definition(type))))
    checkEnums(tree);
  return {
    kind: "query" as const,
    ...(dynamic ? { dynamic: true } : {}),
    text: compileBindings(text, params),
    params,
  };
}

/**
 * Sends only the Enum parameters of a query as text, as an import does. Without
 * that, ClickHouse compares them by number, which can match other rows. An
 * import also converts times to UTC, so values that are written for the file
 * need the other parameters as they are.
 */
export function bindEnums(sql: string, tree: unknown) {
  const { params } = inspectQuery(sql, tree);
  const enums = Object.entries(params).filter(([, type]) =>
    hasEnum(definition(type)),
  );
  return enums.length ? compileBindings(sql, Object.fromEntries(enums)) : sql;
}

// Whether a node uses a name that WITH gives to a parameter, or to anything
// calculated from one. Scopes can hide some of these names, and those only make
// the row type less exact.
function namedParameters(
  tree: unknown,
  reads: ReturnType<typeof unclearLookups>,
) {
  const names = new Set<string>();
  // CTEs that a name changes. Their columns are ordinary values, but a scalar
  // subquery can read them.
  const tables = new Set<string>();
  const aliased: [string, unknown][] = [];
  const ctes: [string, unknown][] = [];
  function uses(value: unknown, direct = false): boolean {
    if (!value || typeof value !== "object" || kind(value) === "Literal")
      return false;
    if (kind(value) === "QueryParameter") return direct;
    if (reads(value as Record<string, unknown>)) return true;
    // inspectRead checks the select list of a subquery itself. A name can also
    // decide its value from WHERE.
    if (kind(value) === "SelectQuery" && direct) return false;
    if (kind(value) === "TableIdentifier")
      return tables.has(String((value as { name?: unknown }).name));
    // A name can be an identifier, a function or the argument of APPLY.
    return Object.entries(value).some(([key, child]) =>
      // A quoted name can contain a dot, so the first part is more exact.
      key === "name_parts"
        ? Array.isArray(child) && names.has(String(child[0]))
        : typeof child === "string"
          ? key !== "alias" &&
            key !== "type" &&
            (names.has(child) || names.has(child.split(".")[0]!))
          : uses(child, direct),
    );
  }
  function collect(value: unknown, inWith: boolean) {
    if (!value || typeof value !== "object") return;
    const { alias } = value as { alias?: unknown };
    if (typeof alias === "string") {
      if (inWith && uses(value, true)) names.add(alias);
      aliased.push([alias, value]);
    }
    if (kind(value) === "WithElement")
      ctes.push([String((value as { name?: unknown }).name), value]);
    // A function refers to a named window by a string.
    if (kind(value) === "WindowListElement")
      aliased.push([String((value as { name?: unknown }).name), value]);
    // The alias of a table is not a value.
    if (kind(value) === "TableExpression") {
      const { subquery, table_function } = value as Record<string, unknown>;
      for (const source of [subquery, table_function])
        if (source && typeof source === "object")
          Object.values(source).forEach((child) => collect(child, false));
      return;
    }
    for (const [key, child] of Object.entries(value))
      collect(child, kind(value) === "SelectQuery" ? key === "with" : inWith);
  }
  collect(tree, false);
  let size;
  do {
    size = names.size + tables.size;
    for (const [alias, value] of aliased) if (uses(value)) names.add(alias);
    for (const [cte, value] of ctes) if (uses(value)) tables.add(cte);
  } while (names.size + tables.size > size);
  return (value: unknown) => names.size + tables.size > 0 && uses(value);
}

// Walk every subtree, including window definitions, CTEs and UNION branches.
// ClickHouse owns expression semantics. This pass only enforces transport,
// source and binding constraints and is not a sandbox for untrusted SQL.
export function inspectRead(
  tree: unknown,
  params: Fields,
  disabled?: ReadonlySet<string>,
) {
  let dynamic = false;
  // The rows of a dictionary are values too, and no analysis has them.
  const isUnclear = unclearLookups(tree);
  // A subquery inside an expression gives one value, whatever its key is.
  const reads = (node: Record<string, unknown>) =>
    kind(node) === "Subquery" ? hasLookup(node) : isUnclear(node);
  const usesNamed = namedParameters(tree, reads);
  // A subquery is one value in the query around it, so its type is not enough.
  const outer = new Set(
    (tree as { list_of_selects?: { children?: unknown[] } }).list_of_selects
      ?.children,
  );
  // Values in a computed projection can change its name or type (e.g.
  // tupleElement). A sample is no proof of a static contract. Filters,
  // LIMIT and aliased parameter leaves can retain precise row inference.
  function depends(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    if (kind(value) === "QueryParameter") return true;
    if (reads(value as Record<string, unknown>)) return true;
    if (kind(value) === "SelectQuery") return false;
    return Object.values(value).some(depends);
  }
  function checkFunction(fn: string) {
    if (
      disabled?.has(fn.toLowerCase()) ||
      /^(?:dict(?:Get|Has|IsIn)|joinGet|addressTo|filesystem|fuzz)/i.test(fn) ||
      /^(?:sleep|sleepEachRow|file|url|s3|s3Cluster|hdfs|azureBlobStorage|gcs|mysql|postgresql|odbc|jdbc|sqlite|mongodb|redis|remote|remoteSecure|cluster|clusterAllReplicas|executable|throwIf|catboostEvaluate|modelEvaluate|initializeAggregation|evalMLMethod|demangle|tcpPort|hostName|hasColumnInTable|getSetting|getServerSetting|getMergeTreeSetting|getClientHTTPHeader|getMacro|environment|buildId|serverUUID|readFile)$/i.test(
        fn,
      )
    )
      throw Error("Function disabled during analysis: " + fn);
  }
  function visit(value: unknown, parent?: Record<string, unknown>) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent);
      return;
    }
    const item = value as Record<string, unknown>;
    if (item.type === "QueryParameter") {
      if (item.param_type === "Identifier" && parent?.type !== "Identifier")
        throw Error("Only column identifiers can be bound dynamically");
      if (item.param_type === "Identifier") dynamic = true;
      parameter(params, item, true);
      return;
    }
    if (
      item.type === "SetQuery" ||
      item.settings ||
      item.format_ast ||
      item.out_file ||
      item.is_outfile_append ||
      item.is_outfile_truncate ||
      item.is_into_outfile_with_stdout
    )
      throw Error(
        "SQL imports own FORMAT and settings. Output files are disabled.",
      );
    if (item.type === "TableExpression") {
      if (item.table_function) {
        const fn = name((item.table_function as Record<string, unknown>).name);
        if (!/^(numbers|numbers_mt|generateSeries|zeros|zeros_mt)$/i.test(fn))
          throw Error(
            "External or unknown table function disabled during analysis: " +
              fn,
          );
      } else if (!item.database_and_table_name && !item.subquery)
        throw Error("Unknown table source");
    }
    if (item.type === "TableIdentifier" && item.children)
      throw Error("Dynamic table sources are disabled");
    if (item.type === "Function") {
      const fn = name(item.name);
      if (/^(?:global)?(?:not)?in$/i.test(fn)) {
        const rhs = (item.arguments as { children?: unknown[] })?.children?.[1];
        if (kind(rhs) === "Identifier" && depends(rhs))
          throw Error("Dynamic table sources are disabled");
      }
      if (isLookup(item) && !disabled?.has(fn.toLowerCase())) {
        const use = dictionaryUse(item);
        if (typeof use === "string") throw Error(use);
      } else checkFunction(fn);
    }
    // APPLY(name) and arrayMap(name, xs) call a function by its bare name.
    const named = namedFunction(item);
    if (named === "")
      throw Error("Only column identifiers can be bound dynamically");
    if (named) checkFunction(named);
    if (item.type === "SelectQuery") {
      const list = item.select as { children?: unknown[] };
      // SELECT * includes the columns of an ARRAY JOIN.
      if (
        list?.children?.some((column) =>
          /Asterisk|Columns/.test(String(kind(column))),
        ) &&
        (
          item.tables as { children?: { array_join?: unknown }[] }
        )?.children?.some((source) => usesNamed(source.array_join))
      )
        dynamic = true;
      for (const column of list?.children ?? []) {
        if (
          kind(column) === "QueryParameter" &&
          (column as { alias?: string }).alias
        )
          continue;
        if (
          outer.has(item) &&
          plainLookup(column as Record<string, unknown>, usesNamed)
        )
          continue;
        if (depends(column) || usesNamed(column)) dynamic = true;
      }
    }
    for (const child of Object.values(item)) visit(child, item);
  }
  visit(tree);
  return dynamic;
}

// Also consumed by the credential-free SQL loader and bundler.
export function joinProfile() {
  const value = process.env.CLICKBOX_JOIN_USE_NULLS;
  if (value === undefined) return false;
  if (value !== "0" && value !== "1")
    throw Error("CLICKBOX_JOIN_USE_NULLS must be 0 or 1");
  return value === "1";
}
