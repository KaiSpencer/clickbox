import { isLookup, lookups, namedFunction } from "@clickbox/core/functions";
import { unmarked } from "@clickbox/core/exact";
import { children, isNode, node, text, type Node } from "@clickbox/core/tree";

// What a statement depends on, read from the parser's tree. Admission decides
// which SQL is accepted. These facts must hold for anything it accepts.
const parts = (value: Node) =>
  Array.isArray(value.name_parts) ? value.name_parts.map(String) : [];
export const membership = /^(global)?(not)?(null)?in(ignoreset)?$/i;

function identifiers(value: unknown, found = new Set<string>()) {
  if (!value || typeof value !== "object") return found;
  const { type, name, column_name, arguments: list } = node(value);
  // x -> x + a reads a. Its parameter hides any column called x.
  if (type === "Function" && name === "lambda") {
    const [parameters, ...body] = children(list);
    const bound = [...identifiers(parameters)];
    for (const used of identifiers(body))
      if (!bound.some((parameter) => names(used, parameter))) found.add(used);
    return found;
  }
  if (type === "Identifier") found.add(text(name));
  if (type === "Assignment") found.add(text(column_name));
  for (const child of Object.values(value)) identifiers(child, found);
  return found;
}

// Whether an identifier names a column or part of it. A nested column and a
// field of a tuple are both written column.part.
export const names = (identifier: string, column: string) =>
  identifier === column || identifier.startsWith(column + ".");

// Every name that part of an identifier can stand for. In t.a.b, t can be a
// table and a.b a nested column, or b a field of column a. Quotes do not
// change this: ClickHouse also reads `a.b` as field b of column a.
export function columnsIn(identifier: string): readonly string[] {
  const path = identifier.split(".");
  return path.flatMap((_, from) =>
    path.slice(from).map((_, i) => path.slice(from, from + i + 1).join(".")),
  );
}

// Columns that cannot change without rebuilding the table: its keys, and the
// columns its engine names, such as the version of ReplacingMergeTree.
// A TTL also names columns, but it can be changed in place.
export function keyColumns(storage: unknown) {
  const { order_by, primary_key, partition_by, sample_by, engine } =
    node(storage);
  return identifiers([
    order_by,
    primary_key,
    partition_by,
    sample_by,
    node(engine).arguments,
  ]);
}

export type ColumnUse = {
  readonly clause: string;
  // The column that declares the clause. Dropping it drops the clause too.
  readonly owner?: string;
  readonly columns: ReadonlySet<string>;
  readonly projection?: boolean;
  // An index on columns alone. Any integer type works there.
  readonly plain?: boolean;
  // A projection that selects *. ClickHouse can drop a column that only the
  // wildcard covers, but it refuses to rename any.
  readonly star?: boolean;
  // The dictionaries that a default looks something up in.
  readonly dictionaries?: DictionaryUses;
};
/** The attributes that something looks up, by dictionary. */
export type DictionaryUses = ReadonlyMap<string, ReadonlySet<string>>;
export const dictionaryUses = (value: unknown): DictionaryUses => {
  const uses = new Map<string, Set<string>>();
  for (const use of lookups(value)) {
    // Validation refuses a lookup whose names are not known.
    if (typeof use === "string") continue;
    const names = uses.get(use.dictionary) ?? new Set();
    for (const name of use.attributes) names.add(name);
    uses.set(use.dictionary, names);
  }
  return uses;
};
const plainColumns = (value: unknown): boolean => {
  const current = node(value);
  return (
    current.type === "Identifier" ||
    (current.type === "Function" &&
      current.name === "tuple" &&
      children(current.arguments).every(plainColumns))
  );
};
export const tableTTL = "the table TTL";
export const indexClause = (name: string) => "INDEX " + name;
export const projectionClause = (name: string) => "PROJECTION " + name;
// Clauses other than the keys that name columns. ClickHouse refuses to drop
// such a column. It can rename one, except in a projection.
export function columnUses(ast: unknown): readonly ColumnUse[] {
  const { columns_list, storage } = node(ast);
  const list = node(columns_list);
  const uses: ColumnUse[] = [];
  const add = (clause: string, value: unknown, owner?: string) => {
    const columns = identifiers(value);
    const dictionaries = dictionaryUses(value);
    // A key such as rand64() uses no column.
    if (!columns.size && !dictionaries.size) return;
    uses.push({
      clause,
      columns,
      ...(owner && { owner }),
      ...(dictionaries.size && { dictionaries }),
    });
  };
  for (const column of children(list.columns)) {
    const name = text(column.name);
    add(text(column.default_specifier), column.default_expression, name);
    add("TTL", column.ttl, name);
  }
  for (const index of children(list.indices))
    uses.push({
      clause: indexClause(text(index.name)),
      columns: identifiers(index),
      plain: plainColumns(index.expression),
    });
  for (const constraint of children(list.constraints))
    add("CONSTRAINT " + text(constraint.name), constraint);
  for (const projection of children(list.projections))
    uses.push({
      clause: projectionClause(text(projection.name)),
      columns: identifiers(projection),
      projection: true,
      star: compared(projection.query).length > 0,
    });
  add(tableTTL, node(storage).ttl_table);
  return uses;
}

// The columns whose value depends on a column, directly or through another one.
export function computedFrom(uses: readonly ColumnUse[], column: string) {
  const found = new Set([column]);
  for (const name of found)
    for (const { owner, clause, columns } of uses)
      if (owner && clause !== "TTL")
        if ([...columns].some((c) => names(c, name))) found.add(owner);
  found.delete(column);
  return [...found];
}

// The text of a definition, to compare it after renames. ClickHouse does not
// rename a column in an index that uses a field of it.
export const comparable = (
  value: unknown,
  renamed: ReadonlyMap<string, string> = new Map(),
) =>
  JSON.stringify(value, (_, part) =>
    node(part).type === "Identifier"
      ? { type: "Identifier", name: renamed.get(text(part.name)) ?? part.name }
      : part,
  );

// The definition of each index of a table, with columns renamed.
export const indexes = (ast: unknown, renamed?: ReadonlyMap<string, string>) =>
  new Map(
    children(node(node(ast).columns_list).indices).map((index) => [
      text(index.name),
      comparable(index, renamed),
    ]),
  );

// The same for each projection, with the names that it gives to its columns.
// ClickHouse never renames a column in one.
export const projections = (ast: unknown) =>
  new Map(
    children(node(node(ast).columns_list).projections).map((projection) => [
      text(projection.name),
      JSON.stringify(projection),
    ]),
  );

/** The names of the indexes and projections that an ALTER TABLE adds. */
export const declaredParts = (ast: unknown) =>
  children(node(ast).command_list).flatMap((command) =>
    [command.index_decl, command.projection_decl].flatMap((part) =>
      part ? [text(node(part).name)] : [],
    ),
  );

export const storageOf = (ast: unknown) => node(node(ast).storage);

// Whether a projection of this CREATE TABLE or ALTER TABLE has a WHERE.
export const filtersProjection = (ast: unknown) =>
  [
    ...children(node(node(ast).columns_list).projections),
    ...children(node(ast).command_list).map((c) => node(c.projection_decl)),
  ].some((projection) => !!node(projection.query).where);

// What a CREATE TABLE or an ALTER TABLE sets, by name. RESET SETTING gives none.
export function assignedSettings(ast: unknown) {
  const lists = [
    node(storageOf(ast).settings).changes,
    ...children(node(ast).command_list).map(
      (command) => node(command.settings_changes).changes,
    ),
  ];
  return new Map(
    lists.flatMap((list) =>
      Array.isArray(list)
        ? list
            .map(node)
            .map(({ name, value }) => [
              text(name),
              text(node(value).value).toLowerCase(),
            ])
        : [],
    ) as [string, string][],
  );
}
// What merges do with the projections of a table that removes rows, and what
// DELETE FROM does. By default, ClickHouse refuses both.
export const mergeMode = "deduplicate_merge_projection_mode";
export const deleteMode = "lightweight_mutation_projection_mode";

// The settings that a CREATE TABLE names.
export function declaredSettings(ast: unknown): readonly string[] {
  const { changes } = node(node(node(ast).storage).settings);
  return Array.isArray(changes)
    ? changes.map((change) => text(node(change).name))
    : [];
}

const quoteString = (value: string) =>
  "'" +
  value
    .replace(/[\\']/g, "\\$&")
    .replaceAll("\n", "\\n")
    .replaceAll("\0", "\\0") +
  "'";
// The SQL of a comment. ClickHouse treats an empty one as none.
export const commentOf = (declaration: unknown) => {
  const value = text(node(node(node(declaration).comment).value).value);
  return value ? unmarked(quoteString(value)) : undefined;
};
// The settings that ALTER TABLE ... MODIFY SETTING and RESET SETTING name.
export function alteredSettings(ast: unknown) {
  const commands = children(node(ast).command_list);
  const changes = commands.flatMap((command) => {
    const list = node(command.settings_changes).changes;
    return Array.isArray(list) ? list.map(node) : [];
  });
  return {
    set: changes.map((change) => text(change.name)),
    reset: commands
      .flatMap((command) => children(command.settings_resets))
      .map((setting) => text(setting.name)),
  };
}

// JSON writes -0 as 0, and both inf and nan as null.
const everyNumber = (_: string, value: unknown) =>
  Object.is(value, -0)
    ? "-0"
    : typeof value === "number" && !Number.isFinite(value)
      ? String(value)
      : value;
const defaults = (table: unknown) =>
  declarations(table).map(({ default_specifier, default_expression }) => [
    default_specifier,
    default_expression,
  ]);
const constraints = (table: unknown) =>
  children(node(node(table).columns_list).constraints);
// What a query that names only columns, or a view that writes, can depend on in
// a CREATE TABLE, apart from the names and types of the columns.
export const columnShape = (table: unknown) =>
  JSON.stringify([defaults(table), constraints(table)], everyNumber);
// What a query for which readsStorage is true can also depend on.
export function storageShape(table: unknown) {
  const storage = node(node(table).storage);
  const { engine, sample_by, partition_by, order_by, primary_key } = storage;
  const { indices, projections } = node(node(table).columns_list);
  return JSON.stringify(
    [
      engine,
      sample_by,
      partition_by,
      order_by,
      primary_key,
      indices,
      projections,
    ],
    everyNumber,
  );
}
// Whether a query asks for more than the columns of its tables.
export function readsStorage(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(readsStorage);
  const current = node(value);
  return (
    !!current.final ||
    !!current.sample_size ||
    (current.type === "Identifier" &&
      virtualColumn.test(text(current.name).split(".").at(-1)!)) ||
    Object.values(current).some(readsStorage)
  );
}

// The columns that ALTER TABLE ... ADD COLUMN declares.
export const declaredColumns = (value: unknown): readonly string[] =>
  declarations(value).map((column) => text(column.name));
// The same, with the fields of a Nested column, which ClickHouse stores as
// separate columns.
export const storedColumns = (value: unknown): readonly string[] =>
  declarations(value).flatMap((column) => {
    const type = node(column.data_type);
    const fields = type.name === "Nested" ? children(node(type.arguments)) : [];
    return fields.length
      ? fields.map((field) => text(column.name) + "." + text(field.name))
      : [text(column.name)];
  });
export function declarations(value: unknown): readonly Node[] {
  if (!value || typeof value !== "object") return [];
  const current = node(value);
  if (current.type === "ColumnDeclaration") return [current];
  return Object.values(value).flatMap(declarations);
}

// A name in WITH hides a table for the elements after it, for the query and
// for everything nested in it. An element that reads its own name reads the
// table. With RECURSIVE it reads itself, but only in a UNION and only after the
// first query of that UNION.
type Scope = ReadonlyMap<
  string,
  { readonly query: unknown; readonly scope: Scope }
>;
const none: Scope = new Map();
// WITH [1, 2] AS a gives a name to a value. After IN it hides the table a, and
// after FROM it does not. No table has a name like this one.
const valueName = (name: string) => "\0" + name;
const extend = (scope: Scope, element: Node): Scope =>
  new Map(scope).set(
    element.type === "WithElement"
      ? text(element.name)
      : valueName(text(element.alias)),
    { query: element.subquery, scope },
  );
const within = (select: Node, outer: Scope): Scope =>
  children(select.with).reduce(extend, outer);

export type TableFunction = {
  readonly name: string;
  readonly arguments: readonly unknown[];
};
// An argument that names an alias or a query parameter gives a value that only
// ClickHouse knows. Do not let it pass for the name of a table.
const argument = (value: Node, named: ReadonlySet<string>): Node => {
  if (value.type === "Function" && value.arguments)
    return {
      ...value,
      arguments: {
        ...node(value.arguments),
        children: children(value.arguments).map((c) => argument(c, named)),
      },
    };
  const name = text(value.name);
  return value.type === "QueryParameter" ||
    (value.type === "Identifier" &&
      (!name || named.has(name) || named.has(parts(value)[0] ?? "")))
    ? { type: "Unknown" }
    : value;
};
// remote('host', merge('db', 'x')) nests one function in another.
const tableFunctions = (
  value: unknown,
  named: ReadonlySet<string>,
): readonly TableFunction[] => {
  const current = node(value);
  if (current.type !== "Function") return [];
  const args = children(current.arguments).map((c) => argument(c, named));
  return [
    { name: text(current.name), arguments: args },
    ...args.flatMap((arg) => tableFunctions(arg, named)),
  ];
};

export type Reads = {
  // Tables in FROM and JOIN, at any depth.
  readonly tables: ReadonlySet<string>;
  // Names after IN. Each may be a table, a column or an alias.
  readonly members: ReadonlySet<string>;
  // Those of them that WITH does not define, so ClickHouse looks for a table.
  readonly memberTables: ReadonlySet<string>;
  // Tables that must keep their number of columns: those after IN, and those
  // read with a wildcard where ClickHouse compares the number of columns.
  readonly width: ReadonlySet<string>;
  // Functions in FROM, such as merge('db', '^events_'), and those of them that
  // must keep their number of columns. Their arguments can name local tables.
  // The first set also has every hasColumnInTable().
  readonly functions: ReadonlySet<TableFunction>;
  readonly functionWidth: ReadonlySet<TableFunction>;
  // Every name used as a column, without telling which table has it.
  readonly columns: ReadonlySet<string>;
  // The first part of each of those names. A new column with one of these names
  // can change what the query refers to.
  readonly roots: ReadonlySet<string>;
  // The query selects columns that it does not name.
  readonly star: boolean;
};
const wildcard = /^(Qualified)?(Asterisk|Columns\w*Matcher)$/;
// COLUMNS(a, b) lists its columns, so it never grows.
const grows = (type: string) =>
  wildcard.test(type) && !type.endsWith("ListMatcher");
// APPLY runs a function on each column, and it may not accept a new one.
const applies = (item: Node) =>
  children(item.transformers).some((t) => t.type === "ColumnsApplyTransformer");
// Wildcards that can stop working when a table gets another column. ClickHouse
// expands f(*) to one argument for each column, and whether f accepts them can
// depend on their types. Only count(*) and a plain item in the select list are
// safe. count(t.*) expands like any other function. With GROUP BY, the select
// list may not name a column outside the key either. A position such as ORDER
// BY 2 can point at another column. DISTINCT compares every column, also those
// that the view does not return.
// Not covered: a wildcard that matches no columns yet, next to an aggregate.
function compared(value: unknown): readonly Node[] {
  if (Array.isArray(value)) return value.flatMap(compared);
  if (!isNode(value)) return [];
  const type = text(value.type);
  // These have their own tables.
  if (type === "Subquery" || type === "TableExpression") return [];
  if (type === "SelectQuery") {
    const { select, ...rest } = value;
    const plain =
      !value.distinct &&
      !value.group_by &&
      !value.group_by_all &&
      !value.order_by_all &&
      !value.limit_by_all &&
      ![
        ...children(value.order_by).map((item) => node(item.expression)),
        ...children(value.limit_by),
      ].some((item) => item.type === "Literal");
    return [
      ...children(select).flatMap((item) =>
        plain && grows(text(item.type)) && !applies(item)
          ? compared(Object.values(item))
          : compared(item),
      ),
      ...compared(Object.values(rest)),
    ];
  }
  if (type === "Function" && /^count$/i.test(text(value.name))) {
    const { arguments: list, ...rest } = value;
    const [only, ...more] = children(list);
    if (only?.type === "Asterisk" && !only.transformers && !more.length)
      return compared(Object.values(rest));
  }
  return [...(grows(type) ? [value] : []), ...compared(Object.values(value))];
}
// A subquery that gives one value, as in x > (SELECT max(x) FROM t). ClickHouse
// can run it to find the types of the query. Those in FROM, WITH and IN are
// different.
export function hasScalarSubquery(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasScalarSubquery);
  if (!isNode(value)) return false;
  const type = text(value.type);
  if (type === "Subquery") return true;
  const inside = (item: unknown) =>
    isNode(item) && item.type === "Subquery"
      ? hasScalarSubquery(item.children)
      : hasScalarSubquery(item);
  if (type === "TableExpression" || type === "WithElement")
    return Object.values(value).some(inside);
  if (
    type === "Function" &&
    /^(global)?(not)?(null)?in$/i.test(text(value.name))
  ) {
    const [left, ...right] = children(value.arguments);
    return hasScalarSubquery(left) || right.some(inside);
  }
  return Object.values(value).some(hasScalarSubquery);
}
// ClickHouse 21.2 turned enable_global_with_statement on. With an older value
// for compatibility, some servers turn it off again inside the query, whatever
// the query around it sets. A value that is not a version counts as older.
export function hidesOuterWith(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hidesOuterWith);
  if (!isNode(value)) return false;
  if (value.type !== "SetQuery")
    return Object.values(value).some(hidesOuterWith);
  return [value.changes].flat().some((change) => {
    if (!isNode(change) || change.name !== "compatibility") return false;
    const version = isNode(change.value) ? text(change.value.value) : "";
    const [, major, minor] = /^(\d+)\.(\d+)(\.\d+)*$/.exec(version) ?? [];
    if (!major) return true;
    return +major < 21 || (+major === 21 && Number(minor) < 2);
  });
}
export function queryReads(query: unknown): Reads {
  const aliased = new Set(aliases(query));
  const tables = new Set<string>();
  const members = new Set<string>();
  const memberTables = new Set<string>();
  const width = new Set<string>();
  const columns = new Set<string>();
  const roots = new Set<string>();
  const functions = new Set<TableFunction>();
  const functionWidth = new Set<TableFunction>();
  let star = false;
  // Adds the tables behind one source of a query.
  const source = (from: Node, scope: Scope): void => {
    const name = text(node(from.database_and_table_name).name);
    const named = scope.get(name);
    if (from.subquery) widen(from.subquery, scope);
    else if (named) widen(named.query, named.scope);
    else if (name) width.add(name);
    for (const item of tableFunctions(from.table_function, aliased)) {
      functionWidth.add(item);
      // view(SELECT ...) is a subquery.
      for (const query of item.arguments) widen(query, scope);
    }
  };
  // Adds the tables that the given wildcards of one query expand.
  const expand = (
    select: Node,
    wildcards: readonly Node[],
    scope: Scope,
  ): void => {
    const sources = children(select.tables).map((element) => {
      const from = node(element.table_expression);
      const table = node(from.database_and_table_name);
      return {
        from,
        // NATURAL JOIN compares every column that both sides have.
        natural: !!node(element.table_join).is_natural,
        name: text(table.name),
        alias: text(table.alias) || text(node(from.subquery).alias),
      };
    });
    // Where two sources share a column name, ClickHouse qualifies one of them in
    // the result, so a new column can rename or replace another one.
    const joined =
      children(select.select).some((item) => grows(text(item.type))) &&
      sources.filter(({ from }) => from.type).length > 1;
    if (joined || sources.some((s) => s.natural))
      for (const { from } of sources) source(from, scope);
    for (const { from } of sources)
      if (from.column_aliases) source(from, scope);
    for (const item of wildcards) {
      const qualifier = node(item.qualifier);
      const by = text(qualifier.name);
      // db.t.* names a table. t.* names an alias or a table without one.
      const own = sources.filter(({ name, alias }) =>
        parts(qualifier).length > 1
          ? name === by
          : by &&
            (alias ? alias === by : name === by || name.endsWith("." + by)),
      );
      for (const { from } of own.length ? own : sources) source(from, scope);
    }
  };
  // Finds the tables that decide how many columns a query returns.
  const widen = (value: unknown, scope: Scope): void => {
    const current = node(value);
    if (current.type === "Subquery")
      for (const child of children(current)) widen(child, scope);
    if (current.type === "SelectWithUnionQuery") {
      const [first, ...rest] = children(current.list_of_selects);
      widen(first, scope);
      const shared = first ? within(first, scope) : scope;
      for (const select of rest) widen(select, shared);
    }
    if (current.type === "SelectQuery")
      expand(
        current,
        children(current.select).filter((item) => grows(text(item.type))),
        within(current, scope),
      );
  };
  const walk = (value: unknown, scope: Scope): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const child of value) walk(child, scope);
      return;
    }
    const current = node(value);
    const type = text(current.type);
    if (type === "SelectWithUnionQuery") {
      // The first query's WITH also applies to the queries after it.
      const [first, ...rest] = children(current.list_of_selects);
      // UNION, INTERSECT and EXCEPT need the same number on every side.
      if (rest.length) widen(current, scope);
      walk(first, scope);
      const shared = first ? within(first, scope) : scope;
      for (const select of rest) walk(select, shared);
      return;
    }
    if (type === "SelectQuery") {
      const { with: elements, ...rest } = current;
      let inner = scope;
      for (const element of children(elements)) {
        const next = extend(inner, element);
        const selects = children(
          node(children(element.subquery)[0]).list_of_selects,
        );
        const recursive = !!current.recursive_with && selects.length > 1;
        if (recursive) walk(selects[0], inner);
        walk(element, recursive ? next : inner);
        inner = next;
      }
      expand(current, compared(current), inner);
      // A new column in a wildcard can also repeat the name of another item.
      const items = children(current.select);
      if (items.some((item) => grows(text(item.type))))
        for (const item of items)
          roots.add(text(item.alias) || (parts(item).at(-1) ?? ""));
      // In a join, t.a is called a in the result only while no other source has
      // an a. An alias fixes the name.
      if (children(current.tables).length > 1)
        for (const item of items)
          if (!item.alias)
            // t.a.b can be field b of column a.
            for (const name of identifiers(item))
              for (const part of name.split(".")) roots.add(part);
      walk(Object.values(rest), inner);
      return;
    }
    if (type === "TableExpression")
      for (const item of tableFunctions(current.table_function, aliased))
        functions.add(item);
    // c(a, b) AS (SELECT ...) must list every column.
    if (type === "WithElement" && current.aliases)
      widen(current.subquery, scope);
    if (type === "TableIdentifier" && !scope.has(text(current.name)))
      tables.add(text(current.name));
    if (type === "Function" && /^hasColumnInTable$/i.test(text(current.name)))
      functions.add({
        name: text(current.name),
        arguments: children(current.arguments).map((c) => argument(c, aliased)),
      });
    if (type === "Function" && membership.test(text(current.name))) {
      const right = children(current.arguments)[1];
      if (right?.type === "Identifier") {
        const name = text(right.name);
        const named = scope.get(name);
        if (named) widen(named.query, named.scope);
        else {
          members.add(name);
          if (!scope.has(valueName(name))) {
            memberTables.add(name);
            width.add(name);
          }
        }
      }
    }
    // These do not compare the number of columns, so skip the check below.
    const free =
      type === "Function" && text(current.name).toLowerCase() === "exists"
        ? children(current.arguments)[0]
        : type === "TableExpression" || type === "WithElement"
          ? current.subquery
          : undefined;
    if (node(free).type === "Subquery") {
      walk(children(free), scope);
      if (type === "Function") return;
      const { subquery: _, ...rest } = current;
      walk(Object.values(rest), scope);
      return;
    }
    // Any other subquery is a value or follows IN.
    if (type === "Subquery") widen(current, scope);
    if (type === "Identifier") {
      const name = text(current.name);
      for (const column of columnsIn(name)) columns.add(column);
      roots.add(parts(current)[0] ?? name).add(name.split(".")[0]!);
    }
    if (wildcard.test(type)) star = true;
    // NATURAL JOIN compares every column the two tables share.
    if (type === "TableJoin" && current.is_natural) star = true;
    walk(Object.values(current), scope);
  };
  walk(query, none);
  return {
    tables,
    members,
    memberTables,
    width,
    functions,
    functionWidth,
    columns,
    roots,
    star,
  };
}

// The table whose inserts run a materialized view. ClickHouse uses the
// leftmost table, through subqueries and WITH.
export function trigger(
  query: unknown,
  scope: Scope = none,
  // Gets each name on the way there, and its alias or an empty text.
  pass?: (name: string, alias: string) => void,
): string | undefined {
  const current = node(query);
  if (current.type === "Subquery")
    return trigger(children(current)[0], scope, pass);
  if (current.type === "SelectWithUnionQuery")
    return trigger(children(current.list_of_selects)[0], scope, pass);
  if (current.type !== "SelectQuery") return undefined;
  const inner = within(current, scope);
  const from = node(children(current.tables)[0]?.table_expression);
  if (from.subquery) {
    pass?.("", text(node(from.subquery).alias));
    return trigger(from.subquery, inner, pass);
  }
  const table = node(from.database_and_table_name);
  const name = text(table.name);
  pass?.(name, text(table.alias));
  const element = inner.get(name);
  return element
    ? trigger(element.query, element.scope, pass)
    : name || undefined;
}

/**
 * The tables whose stored rows an incremental view reads. These are all but its
 * source, which gives it only the inserted ones. If the query uses a name on the
 * way to the source again, it can read the stored rows of that one too.
 */
export function storedSources(
  query: unknown,
  source: string,
  tables: ReadonlySet<string>,
): readonly string[] {
  const names = new Set<string>();
  const aliased = new Set<string>();
  trigger(query, none, (name, alias) => {
    names.add(name);
    aliased.add(alias);
  });
  const uses = new Map<string, number>();
  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value)) {
      const current = node(value);
      const right = membership.test(text(current.name))
        ? children(current.arguments)[1]
        : undefined;
      for (const { name } of [
        node(current.database_and_table_name),
        // IN n reads the table or subquery n.
        right?.type === "Identifier" ? right : node(undefined),
      ])
        uses.set(text(name), (uses.get(text(name)) ?? 0) + 1);
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(query);
  const again = [...names, ...aliased].some(
    (name) => name && (uses.get(name) ?? 0) > (names.has(name) ? 1 : 0),
  );
  return [...tables].filter((name) => name !== source || again);
}

// Clauses on the way to the table whose inserts run the view that ClickHouse
// refuses there, in any branch of a UNION. It accepts them in other subqueries.
export function sourceClauses(
  query: unknown,
  scope: Scope = none,
): readonly string[] {
  const current = node(query);
  if (current.type === "Subquery" || current.type === "SelectWithUnionQuery") {
    const modes = current.list_of_modes;
    const own = (Array.isArray(modes) ? modes : [])
      .map((mode) => text(mode).split("_")[0]!)
      .filter((mode) => mode !== "UNION");
    const [first, ...rest] =
      current.type === "Subquery"
        ? children(current)
        : children(current.list_of_selects);
    // The first query's WITH also applies to the queries after it.
    const shared = first ? within(first, scope) : scope;
    return [
      ...own,
      ...sourceClauses(first, scope),
      ...rest.flatMap((branch) => sourceClauses(branch, shared)),
    ];
  }
  if (current.type !== "SelectQuery") return [];
  const inner = within(current, scope);
  const from = node(children(current.tables)[0]?.table_expression);
  const element = inner.get(text(node(from.database_and_table_name).name));
  return [
    ...storedClauses(current, from),
    ...(from.subquery
      ? sourceClauses(from.subquery, inner)
      : element
        ? sourceClauses(element.query, element.scope)
        : []),
  ];
}
// Clauses that need a stored table.
const storedClauses = (select: Node, from: Node) => [
  ...(from.final ? ["FINAL"] : []),
  ...(from.sample_size ? ["SAMPLE"] : []),
  ...(select.prewhere ? ["PREWHERE"] : []),
];

// The virtual columns of MergeTree and Memory tables, from DESCRIBE TABLE with
// describe_include_virtual_columns. _partition_value needs a PARTITION BY.
const virtualColumn =
  /^_(block_number|block_offset|database|disk_name|distance|part|part_data_version|part_granule_offset|part_index|part_offset|part_starting_offset|part_uuid|partition_id|partition_value|row_exists|sample_factor|table)$/;
// The columns that a query names, with or without those of its subqueries.
const columnNames = (value: unknown, nested: boolean): readonly Node[] => {
  if (Array.isArray(value)) return value.flatMap((v) => columnNames(v, nested));
  const current = node(value);
  if (current.type === "Subquery" && !nested) return [];
  return current.type === "Identifier"
    ? [current]
    : Object.values(current).flatMap((v) => columnNames(v, nested));
};
// The names that a query gives to its columns, without those of SELECT *.
const outputNames = (query: unknown): readonly string[] =>
  children(node(children(node(node(query).list_of_selects))[0]).select).map(
    (item) => text(item.alias) || (parts(item).at(-1) ?? ""),
  );
// What a view uses on its source table, anywhere in the query, that needs a
// stored table. ClickHouse puts the inserted rows in place of that table, so
// it can create such a view and then refuse every insert.
export function storedUses(
  query: unknown,
  source: string,
  declares: (table: string, column: string) => boolean,
): readonly string[] {
  const found: string[] = [];
  // The names that a column of the source table can be qualified with.
  const owners = new Set([source]);
  const walk = (value: unknown, scope: Scope): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, scope);
      return;
    }
    const current = node(value);
    if (current.type === "SelectWithUnionQuery") {
      const [first, ...rest] = children(current.list_of_selects);
      walk(first, scope);
      walk(rest, first ? within(first, scope) : scope);
      return;
    }
    if (current.type !== "SelectQuery") {
      walk(Object.values(current), scope);
      return;
    }
    const { with: elements, ...rest } = current;
    let inner = scope;
    for (const element of children(elements)) {
      walk(element, inner);
      inner = within({ with: { children: [element] } }, inner);
    }
    // The names that WITH x AS name or a subquery in FROM gives to a value.
    const given = new Set(
      children(elements)
        .filter((e) => {
          const alias = text(e.alias);
          return !columnNames(e, true).some((c) => text(c.name) === alias);
        })
        .map((e) => text(e.alias)),
    );
    const others: string[] = [];
    const returned = new Set<string>();
    let own = false;
    for (const item of children(current.tables)) {
      const from = node(item.table_expression);
      const { name, alias } = node(from.database_and_table_name);
      const query = from.subquery
        ? children(from.subquery)[0]
        : children(inner.get(text(name))?.query)[0];
      for (const output of outputNames(query)) returned.add(output);
      if (!name || inner.has(text(name))) continue;
      if (name !== source) {
        others.push(text(name));
        continue;
      }
      own = true;
      if (alias) owners.add(text(alias));
      found.push(...storedClauses(current, from));
    }
    // Without a qualifier, the name can belong to a query further out. Only a
    // declared column of another table here is certain to come first.
    for (const column of columnNames(current, false)) {
      const name = text(column.name);
      if (
        parts(column).length < 2 &&
        virtualColumn.test(name) &&
        !given.has(name) &&
        (own ||
          !(
            returned.has(name) || others.some((table) => declares(table, name))
          ))
      )
        found.push(name);
    }
    walk(Object.values(rest), inner);
  };
  walk(query, none);
  // A subquery can also name a column of the query around it.
  for (const column of columnNames(query, true)) {
    const [owner, name] = parts(column).slice(-2);
    if (name && owner && owners.has(owner) && virtualColumn.test(name))
      found.push(name);
  }
  return found;
}

// A nested column a.b can also be read through a.
export const clashes = ({ roots }: Reads, column: string) =>
  roots.has(column) || roots.has(column.split(".")[0]!);

export type ViewFacts = {
  readonly reads: Reads;
  readonly destination: string;
  readonly writes: ReadonlySet<string>;
  // Some written columns have no name in the query.
  readonly implicit: boolean;
};
// Whether a change to a table, or to one of its columns, can break a view.
// ClickHouse allows most of these changes, and later inserts then fail.
// A renamed column can also take a name that the query uses for something else.
export const renameBreaksView = (view: ViewFacts, table: string, to: string) =>
  (view.reads.tables.has(table) && clashes(view.reads, to)) ||
  (view.destination === table && view.writes.has(to));
// ClickHouse matches what a view returns to its destination by name and ignores
// the rest. A new column on one side can complete a pair, so that the view
// starts to write a column that had its default until now. This includes a
// MATERIALIZED column, although a new view cannot name one.
// Has says whether a table has the column, and returns whether SELECT * would
// return it too.
export type Wildcard = {
  // Every alias in the query, if the view returns SELECT *.
  readonly wildcard: ReadonlySet<string> | undefined;
};
export const startsWriting = (
  view: ViewFacts & Wildcard,
  table: string,
  column: string,
  has: (table: string, column: string) => boolean,
  returns: (table: string, column: string) => boolean,
) =>
  (!!view.wildcard &&
    view.reads.tables.has(table) &&
    has(view.destination, column)) ||
  (view.destination === table &&
    (view.writes.has(column) ||
      (!!view.wildcard &&
        (view.wildcard.has(column) ||
          [...view.reads.tables].some((source) => returns(source, column))))));
export function aliases(value: unknown): readonly string[] {
  if (!value || typeof value !== "object") return [];
  const own = text(node(value).alias);
  return [...(own ? [own] : []), ...Object.values(value).flatMap(aliases)];
}
// An ordinary view writes nothing.
export const readsOnly = (reads: Reads): ViewFacts => ({
  reads: { ...reads, members: reads.memberTables },
  destination: "",
  writes: new Set(),
  implicit: false,
});
// Whether the query of a view can mean something else after a view that it reads
// got other columns or another order of them, with the same names and types in
// its own result.
export const readsOtherwise = (
  reads: Reads,
  source: string,
  before: readonly string[],
  after: readonly string[],
) =>
  (reads.width.has(source) &&
    (before.length !== after.length ||
      before.some((column, i) => column !== after[i]))) ||
  after.some((c) => !before.includes(c) && clashes(reads, c)) ||
  before.some((c) => !after.includes(c) && reads.columns.has(c));
export function breaksView(
  view: ViewFacts,
  table: string,
  column?: string,
  adding = false,
) {
  if (adding)
    return (
      view.reads.width.has(table) ||
      (!!column && view.reads.tables.has(table) && clashes(view.reads, column))
    );
  if (view.reads.members.has(table)) return true;
  if (
    view.reads.tables.has(table) &&
    (!column || view.reads.star || view.reads.columns.has(column))
  )
    return true;
  return (
    view.destination === table &&
    (!column || view.implicit || view.writes.has(column))
  );
}

// Functions that read or call something outside the database, or that wait.
// The region functions, lemmatize, synonyms and the custom subdomain functions
// read files that the server's configuration names. Functions that identify the
// server or the query, such as hostName and version, are allowed.
// After IN, some of these are table functions.
const outsideFunctions =
  /^(file\w*|filesystem\w*|url\w*Cluster|url|s3\w*|gcs|oss|cosn|azureBlobStorage\w*|hdfs\w*|iceberg\w*|deltaLake\w*|hudi\w*|paimon\w*|remote|remoteSecure|cluster|clusterAllReplicas|mysql|postgresql|sqlite|mongodb|redis|jdbc|odbc|mssql|oracle|hive\w*|bigquery|elasticsearch|ytsaurus|arrow\w*|prometheusQuery\w*|executable\w*|input|eval|loop|merge|mergeTree\w+|dictionary|dictGet\w*|dictHas|dictIsIn|joinGet\w*|hasColumnInTable|catboostEvaluate|generateSerialID|naiveBayes\w*|sleep\w*|predict\w*|assignCentroid|region[A-Z]\w*|lemmatize|synonyms|\w+SubdomainCustom\w*|addressTo\w+|logTrace|showCertificate|zookeeper\w*|getMacro|getServerPort|tcpPort|displayName|getOSKernelVersion|hasThreadFuzzer|getServerSetting|getMergeTreeSetting|getMaxTableNameLengthForDatabase|ai[A-Z]\w*)$/i;

// IN also accepts a table function, and servers keep adding them. Allow only
// functions that build a value there.
const valueFunctions =
  /^(tuple|array\w*|map|range|splitBy\w*|extractAll|to[A-Z]\w*|_?cast|materialize|assumeNotNull|identity|coalesce|if|plus|minus|multiply|divide|negate|concat|now\w*|today|yesterday)$/i;
// Engines that keep their data in this database, or keep none.
const localEngines =
  /^(Replacing|Summing|Aggregating|Collapsing|VersionedCollapsing)?MergeTree$|^(Memory|Null)$/;

// Names the first thing in a statement that reaches outside the target
// database. Replay runs statements in this process, where file() reads local
// files and the URL engine opens a connection as soon as it is created.
// A lookup in a dictionary is allowed in a default and in the query of a view.
export function outside(value: unknown, lookup = false): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const current = node(value);
  const type = text(current.type);
  const name = text(current.name);
  if (current.out_file) return "INTO OUTFILE";
  for (const key of ["table_function", "as_table_function"])
    if (current[key]) return "table function " + text(node(current[key]).name);
  for (const key of ["database", "table_database", "as_database"])
    if (current[key]) return "database " + text(current[key]);
  if (
    type === "TableIdentifier" &&
    (parts(current).length > 1 || name.includes("."))
  )
    return "database " + (parts(current)[0] ?? name.split(".")[0]);
  const engine = text(node(current.engine).name);
  if (type === "Storage" && engine && !localEngines.test(engine))
    return "ENGINE " + engine;
  const reference = namedFunction(current) ?? "";
  if (outsideFunctions.test(reference)) return "function " + reference;
  if (type === "Function") {
    if (outsideFunctions.test(name) && !(lookup && isLookup(current)))
      return "function " + name;
    const right = children(current.arguments)[1];
    if (membership.test(name) && right) {
      // A qualified name is a table in another database unless its first part
      // is a table alias. An output alias does not count, so allow neither.
      if (right.type === "Identifier" && parts(right).length > 1)
        return "qualified name " + text(right.name) + " after IN";
      if (right.type === "Function" && !valueFunctions.test(text(right.name)))
        return "function " + text(right.name) + " after IN";
    }
  }
  for (const [key, child] of Object.entries(value)) {
    const found = outside(
      child,
      lookup ||
        (type === "CreateQuery" && key === "select") ||
        (type === "ColumnDeclaration" && key === "default_expression"),
    );
    if (found) return found;
  }
  return undefined;
}
