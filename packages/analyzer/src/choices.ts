import { definition, type Definition, type Fields } from "clickbox/sql";

type Node = Record<string, unknown>;
// As ClickHouse text. `null` is a missing value.
export type Choice = Record<string, string | null>;

const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);
const args = (node: Node): unknown[] =>
  isNode(node.arguments) && Array.isArray(node.arguments.children)
    ? node.arguments.children
    : [];
const inner = (type: Definition) =>
  type.kind === "Nullable" ? type.children[0]! : type;

// The strings in 'a', ('a', 'b') or ['a', 'b'], and nothing for other values.
export function literalNames(node: unknown): string[] | undefined {
  if (!isNode(node)) return;
  if (node.type === "Literal") return literalNames(node.value);
  const values =
    node.type === "Function" && /^(?:array|tuple)$/i.test(String(node.name))
      ? args(node)
      : node.value;
  if (Array.isArray(values)) {
    const names = values.map(literalNames);
    return names.every((name) => name !== undefined) ? names.flat() : undefined;
  }
  if (node.field_type === "String") return [String(node.value)];
  return node.field_type === "Null" ? [] : undefined;
}

type Result = string | boolean | null | undefined;
// The names that a lambda gives to its arguments.
function lambdaNames(node: unknown): string[] {
  if (!isNode(node) || node.type !== "Function" || node.name !== "lambda")
    return [];
  const [names] = args(node);
  return isNode(names)
    ? args(names).map((name) => (isNode(name) ? String(name.name) : ""))
    : [];
}
const none: ReadonlySet<string> = new Set();
// Inside a lambda without an alias, such as that of arrayMap, these hide the
// aliases of the query.
const hide = (node: Node, hidden: ReadonlySet<string>) =>
  node.alias === undefined
    ? new Set([...hidden, ...lambdaNames(node)])
    : hidden;

const children = (node: unknown): unknown[] =>
  isNode(node) && Array.isArray(node.children) ? node.children : [];
const selects = (node: unknown): Node[] =>
  !isNode(node)
    ? []
    : node.type === "SelectQuery"
      ? [node]
      : [...children(node), ...children(node.list_of_selects)].flatMap(selects);

// The expressions behind the columns of a subquery that take their names from
// elsewhere: a list such as WITH page(id, cursor), or the first SELECT of a
// UNION.
function renamed(query: unknown, columns: unknown): [string, Node][] {
  const all = selects(query);
  const names = (columns ? children(columns) : children(all[0]?.select)).map(
    (item) =>
      isNode(item)
        ? String(
            item.alias ??
              (Array.isArray(item.name_parts)
                ? item.name_parts.at(-1)
                : item.name),
          )
        : "",
  );
  return all.flatMap((select) => {
    const items = children(select.select).filter(isNode);
    // `*` moves the others to positions that are not known here.
    const known =
      items.length === names.length &&
      !items.some(({ type }) => /Asterisk|Matcher/.test(String(type)));
    return names.flatMap((name, i): [string, Node][] => {
      const target = known ? items[i]! : select;
      return target.alias === name ||
        (target.type === "Identifier" && target.name === name)
        ? []
        : [[name, target]];
    });
  });
}

// ClickHouse skips the branch of an if() that a constant rules out, so one
// DESCRIBE hides the mistakes in the others. List every value that an Enum or
// Bool parameter can have where it decides an if(), multiIf() or CASE WHEN.
// CASE x WHEN checks all of its branches.
export function findChoices(
  tree: unknown,
  params: Fields,
  samples: Readonly<Fields> = {},
) {
  // By name only. Scopes can hide some of these, and those only add checks.
  const named = new Map<string, Node[]>();
  const conditions: { node: unknown; hidden: ReadonlySet<string> }[] = [];
  // A name that is only declared, as in WITH {p} AS name.
  const declared = new Set<unknown>();
  const calls: Node[] = [];
  const bound = new Set<string>();
  // The sources of FROM and JOIN, whose aliases are not values, and CTEs.
  const tables = new Set<unknown>();
  // The SELECTs whose columns another SELECT reads.
  const sources: Node[] = [];
  // What is read from in each name, such as `event` in `event.status`.
  const roots = new Set<string>();
  // The SELECT that each node belongs to.
  const scopes = new Map<unknown, Node | undefined>();
  function collect(value: unknown, hidden = none, scope?: Node) {
    if (!value || typeof value !== "object") return;
    if (isNode(value)) {
      scopes.set(value, scope);
      if (value.type === "SelectQuery") scope = value;
      const name =
        value.type === "WithElement" ||
        value.type === "ColumnsReplaceTransformerReplacement"
          ? value.name
          : value.alias;
      if (typeof name === "string")
        named.set(name, [...(named.get(name) ?? []), value]);
      if (value.type === "SelectQuery" && isNode(value.with))
        for (const item of value.with.children as unknown[])
          if (
            isNode(item) &&
            (item.type === "QueryParameter" || item.type === "Identifier")
          )
            declared.add(item);
      for (const [name, target] of value.type === "WithElement" && value.aliases
        ? renamed(value.subquery, value.aliases)
        : value.type === "TableExpression" && value.column_aliases
          ? renamed(value.subquery, value.column_aliases)
          : value.type === "SelectWithUnionQuery" && selects(value).length > 1
            ? renamed(value, undefined)
            : [])
        named.set(name, [...(named.get(name) ?? []), target]);
      if (value.type === "TableExpression")
        for (const child of Object.values(value)) tables.add(child);
      if (value.type === "WithElement") tables.add(value);
      if (value.type === "WithElement" || value.type === "TableExpression")
        sources.push(...selects(value.subquery));
      if (Array.isArray(value.name_parts))
        for (const part of value.name_parts.slice(0, -1))
          roots.add(String(part));
      if (value.type === "Function") {
        calls.push(value);
        if (value.name === "lambda") {
          hidden = hide(value, hidden);
          for (const name of lambdaNames(value)) bound.add(name);
        }
        const list = args(value);
        if (/^(?:if|multiif)$/i.test(String(value.name)))
          conditions.push(
            ...list
              .filter((_, i) => i % 2 === 0 && i < list.length - 1)
              .map((node) => ({ node, hidden })),
          );
      }
    }
    for (const child of Object.values(value)) collect(child, hidden, scope);
  }
  collect(tree);
  const lambdas = (name: string, seen = new Set<string>()): Node[] =>
    seen.has(name)
      ? []
      : (named.get(name) ?? []).flatMap((target) =>
          target.type === "Identifier"
            ? lambdas(String(target.name), seen.add(name))
            : target.name === "lambda"
              ? [target]
              : [],
        );
  // The arguments of a lambda that WITH names stand for what a call passes.
  for (const call of calls)
    for (const target of lambdas(String(call.name)))
      for (const [i, name] of lambdaNames(target).entries()) {
        const value = args(call)[i];
        if (isNode(value)) named.set(name, [...(named.get(name) ?? []), value]);
      }

  // Follow aliases and CTEs. `names` are the literals that the node is compared
  // with, when it is compared with nothing else.
  function walk(
    root: unknown,
    hidden: ReadonlySet<string>,
    found: (parameter: string, names?: string[]) => void,
  ) {
    // Follow each name once for each list that it is compared with.
    const seen = new Map<Node, Set<string>>();
    function visit(
      value: unknown,
      hidden: ReadonlySet<string>,
      names?: string[],
      followed = false,
    ) {
      if (!value || typeof value !== "object") return;
      if (declared.has(value) && !followed) return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item, hidden);
        return;
      }
      const node = value as Node;
      if (node.type === "QueryParameter") {
        found(String(node.name), names);
        return;
      }
      if (
        node.type === "Identifier" ||
        node.type === "TableIdentifier" ||
        node.type === "Function"
      ) {
        const parts = Array.isArray(node.name_parts) ? node.name_parts : [];
        for (const name of new Set([node.name, ...parts])) {
          if (hidden.has(String(name))) continue;
          for (const target of named.get(String(name)) ?? []) {
            if (target.type === "QueryParameter") {
              found(String(target.name), names);
              continue;
            }
            const passed = target.type === "Identifier" ? names : undefined;
            const key = JSON.stringify(passed) ?? "";
            const keys = seen.get(target) ?? new Set();
            if (keys.has(key)) continue;
            seen.set(target, keys.add(key));
            visit(target, none, passed, true);
          }
        }
      }
      const fn =
        node.type === "Function" ? String(node.name).toLowerCase() : "";
      const list = args(node);
      if (/^is(?:not)?null$/.test(fn)) return visit(list[0], hidden, []);
      if (
        list.length === 2 &&
        /^(?:(?:not)?equals|is(?:not)?distinctfrom|(?:global)?(?:not)?in)$/.test(
          fn,
        )
      ) {
        visit(list[0], hidden, literalNames(list[1]));
        visit(list[1], hidden, literalNames(list[0]));
        return;
      }
      if (fn === "lambda") hidden = hide(node, hidden);
      for (const child of Object.values(node)) visit(child, hidden);
    }
    visit(root, hidden, undefined, true);
  }

  const deciding = new Set<string>();
  for (const { node, hidden } of conditions)
    walk(node, hidden, (name) => {
      const { kind } = inner(definition(params[name]!));
      if (kind === "Enum" || kind === "Bool") deciding.add(name);
    });
  // The names that each parameter is compared with anywhere in the query.
  // `undefined` means that any of them could matter.
  const used = new Map<string, Set<string> | undefined>();
  const anyName = Object.values(params).includes("Identifier");
  walk(tree, none, (name, names) => {
    const known = used.has(name) ? used.get(name) : new Set<string>();
    used.set(
      name,
      known && names && !anyName ? new Set([...known, ...names]) : undefined,
    );
  });

  const values = new Map<string, (string | null)[]>();
  for (const name of deciding) {
    const compared = used.get(name);
    const type = definition(params[name]!);
    const { kind, names } = inner(type);
    // The names that nothing is compared with all behave alike, so keep one:
    // the project's sample if it is one of them.
    const others = names.filter((item) => !compared?.has(item));
    const other =
      others.find(
        (item) => Object.hasOwn(samples, name) && item === samples[name],
      ) ?? others[0];
    const list: (string | null)[] =
      kind === "Bool"
        ? ["0", "1"]
        : names.filter(
            (item) => !compared || compared.has(item) || item === other,
          );
    values.set(name, type.kind === "Nullable" ? [...list, null] : list);
  }

  // The parameters that supply a type, or the names in one.
  const types = new Set<string>();
  for (const call of calls) {
    const list = args(call);
    const fn = String(call.name).toLowerCase();
    let type: unknown;
    if (
      /^(?:jsonextract(?:keysandvalues)?(?:caseinsensitive)?|defaultvalueoftypename)$/.test(
        fn,
      )
    )
      type = list.at(-1);
    else if (
      /^(?:_?cast|accuratecast\w*|reinterpret|(?:dynamic|variant|tuple)element)$/.test(
        fn,
      )
    )
      type = list[1];
    else if (fn === "nested") type = list[0];
    walk(type, none, (name) => types.add(name));
  }
  // Those that decide which fields exist. In `event.status`, that is anything
  // that `event` is calculated from.
  const shapes = new Set(types);
  const definedBy = (alias: string) => {
    const found = new Set<string>();
    for (const target of named.get(alias) ?? [])
      if (!tables.has(target)) walk(target, none, (name) => found.add(name));
    return found;
  };
  for (const root of roots)
    for (const name of definedBy(root)) shapes.add(name);
  // The same for one name that ClickHouse does not know. A column such as
  // `orders.status` does not depend on any parameter.
  function fieldParameters(name: string): ReadonlySet<string> {
    const path = "." + name;
    // An alias of a missing field is unknown by its own name.
    const within = (part: string) =>
      part === name || path.includes("." + part + ".");
    // The argument of a lambda can be any value.
    if ([...bound].some(within)) return shapes;
    return new Set(
      [...named.keys()].filter(within).flatMap((part) => [...definedBy(part)]),
    );
  }

  // The value of a condition for a choice. `undefined` means that it depends on
  // something else.
  function evaluate(value: unknown, choice: Choice, depth = 0): Result {
    if (!isNode(value) || depth > 32) return;
    const read = (node: unknown) => evaluate(node, choice, depth + 1);
    if (value.type === "QueryParameter") {
      const name = String(value.name);
      if (!Object.hasOwn(choice, name)) return;
      return inner(definition(params[name]!)).kind === "Bool"
        ? choice[name] && choice[name] === "1"
        : choice[name];
    }
    if (value.type === "Literal" && isNode(value.value)) {
      const { field_type, value: literal } = value.value;
      if (field_type === "Null") return null;
      if (field_type === "String") return String(literal);
      if (field_type === "Bool") return !!literal;
      return field_type === "UInt64" && /^[01]$/.test(String(literal))
        ? String(literal) === "1"
        : undefined;
    }
    if (value.type === "Identifier") {
      const name = String(value.name);
      const targets = named.get(name) ?? [];
      // In a subquery, a column can have the name of an alias outside it.
      return targets.length === 1 &&
        !bound.has(name) &&
        scopes.get(targets[0]) === scopes.get(value)
        ? read(targets[0])
        : undefined;
    }
    if (value.type !== "Function") return;
    const fn = String(value.name).toLowerCase();
    const list = args(value);
    if (fn === "and" || fn === "or") {
      const results = list.map(read);
      const decisive = fn === "or";
      if (results.includes(decisive)) return decisive;
      if (results.includes(undefined)) return;
      return results.includes(null) ? null : !decisive;
    }
    if (fn === "if" || fn === "multiif") {
      for (let i = 0; i < list.length - 1; i += 2) {
        const result = read(list[i]);
        if (result === undefined || typeof result === "string") return;
        if (result) return read(list[i + 1]);
      }
      return read(list.at(-1));
    }
    if (fn === "ifnull" || fn === "coalesce") {
      for (const item of list) {
        const result = read(item);
        if (result !== null) return result;
      }
      return null;
    }
    const left = read(list[0]);
    if (left === undefined) return;
    if (fn === "tostring") {
      if (left === null || typeof left === "string") return left;
      // `true` also stands for the number 1 here.
      const [item] = list;
      return isNode(item) && item.type === "QueryParameter"
        ? String(left)
        : undefined;
    }
    if (/^is(?:not)?distinctfrom$/.test(fn)) {
      const right = read(list[1]);
      return right === undefined ||
        (left !== null && right !== null && typeof left !== typeof right)
        ? undefined
        : (left === right) === (fn === "isnotdistinctfrom");
    }
    if (fn === "isnull") return left === null;
    if (fn === "isnotnull") return left !== null;
    // Other functions, such as ifNull, can replace a NULL.
    if (!/^(?:not|(?:not)?in|(?:not)?equals)$/.test(fn)) return;
    if (left === null) return null;
    if (fn === "not") return typeof left === "boolean" ? !left : undefined;
    if (/^(?:not)?in$/.test(fn)) {
      const names = literalNames(list[1]);
      return names && typeof left === "string"
        ? names.includes(left) === (fn === "in")
        : undefined;
    }
    const right = read(list[1]);
    if (right === null) return null;
    return typeof right === typeof left
      ? (left === right) === (fn === "equals")
      : undefined;
  }

  // Whether a value can differ between choices: it has an if() or one of the
  // deciding parameters, directly or through a name.
  const differing = new Set<string>();
  const differs = (value: unknown): boolean =>
    !!value &&
    typeof value === "object" &&
    ((isNode(value) &&
      ((value.type === "Function" &&
        /^(?:if|multiif)$/i.test(String(value.name))) ||
        (value.type === "QueryParameter" && values.has(String(value.name))) ||
        // A function can be a lambda that WITH names.
        (/^(?:Function|(?:Table)?Identifier)$/.test(String(value.type)) &&
          [
            value.name,
            ...(Array.isArray(value.name_parts) ? value.name_parts : []),
          ].some((name) => differing.has(String(name)))))) ||
      Object.values(value).some(differs));
  let size;
  do {
    size = differing.size;
    for (const [name, targets] of named)
      if (!differing.has(name) && targets.some(differs)) differing.add(name);
  } while (differing.size > size);

  // SQL has many ways to name a column, so any column can come from these.
  const projected = new Set<string>();
  for (const { select } of sources)
    walk(select, none, (name) => projected.add(name));

  // The parameters that a choice brings into play: those in the branches that
  // it selects, and those of a function that takes a value that differs.
  // WITH FILL and window frames compare their bounds, like a function.
  // ClickHouse runs a subquery that stands for a value, and the choice can
  // decide in many ways whether all of it runs, so take all of its parameters.
  function reached(choice: Choice) {
    const found = new Set<string>();
    const seen = [new Set<Node>(), new Set<Node>()] as const;
    function visit(value: unknown, inBranch: boolean, isTable = false): void {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item, inBranch);
        return;
      }
      const node = value as Node;
      if (seen[inBranch ? 1 : 0].has(node)) return;
      seen[inBranch ? 1 : 0].add(node);
      if (node.type === "QueryParameter") {
        if (inBranch) found.add(String(node.name));
        return;
      }
      if (inBranch && node.type === "Identifier")
        for (const name of projected) found.add(name);
      if (typeof node.name === "string") {
        const parts = Array.isArray(node.name_parts) ? node.name_parts : [];
        for (const name of new Set([node.name, ...parts]))
          for (const target of named.get(String(name)) ?? [])
            visit(target, inBranch);
      }
      if (node.type !== "Function") {
        inBranch ||=
          (node.type === "Subquery" && !isTable) ||
          ((node.type === "OrderByElement" ||
            node.type === "WindowDefinition") &&
            differs(node));
        for (const [key, child] of Object.entries(node))
          // Follow the names of WITH from where they are used.
          if (node.type !== "SelectQuery" || key !== "with")
            visit(
              child,
              inBranch,
              node.type === "TableExpression" || node.type === "WithElement",
            );
        return;
      }
      const fn = String(node.name).toLowerCase();
      const list = args(node);
      if (fn !== "if" && fn !== "multiif") {
        const takes = !/^(?:and|or|not|tuple|array)$/.test(fn) && differs(list);
        for (const child of Object.values(node))
          visit(child, inBranch || takes);
        return;
      }
      for (let i = 0; i < list.length; i += 2) {
        if (i === list.length - 1) return visit(list[i], true);
        // ClickHouse skips a later condition once an earlier one is true.
        visit(list[i], inBranch || i > 0);
        const result = evaluate(list[i], choice);
        if (result === undefined || result === true) visit(list[i + 1], true);
        if (result === true) return;
      }
    }
    visit(tree, false);
    return found;
  }
  return { values, reached, shapes, types, fieldParameters };
}

// The choice with the project's samples, or with `false` and the first name.
// `unread` when a sample is not one of the values, such as the number of a name.
export function usualChoice(
  values: ReadonlyMap<string, (string | null)[]>,
  params: Fields,
  samples: Readonly<Fields>,
) {
  const choice: Choice = Object.create(null);
  let unread = false;
  for (const [name, list] of values) {
    choice[name] = list[0]!;
    if (!Object.hasOwn(samples, name)) continue;
    const sample = samples[name]!;
    const value =
      inner(definition(params[name]!)).kind !== "Bool"
        ? sample
        : /^(?:1|t|true|y|yes|on|enabled?)$/i.test(sample)
          ? "1"
          : /^(?:0|f|false|n|no|off|disabled?)$/i.test(sample)
            ? "0"
            : undefined;
    if (value !== undefined && list.includes(value)) choice[name] = value;
    else unread = true;
  }
  return { choice, unread };
}

export const maxChoices = 64;
export const countChoices = (values: ReadonlyMap<string, unknown[]>) =>
  [...values.values()].reduce((total, list) => total * list.length, 1);

export function listChoices(
  values: ReadonlyMap<string, (string | null)[]>,
): Choice[] {
  let choices: Choice[] = [Object.create(null)];
  for (const [name, list] of values)
    choices = choices.flatMap((choice) =>
      list.map((value) =>
        Object.assign(Object.create(null), choice, { [name]: value }),
      ),
    );
  return choices;
}

export const describeChoice = (choice: Choice, params: Fields) =>
  Object.entries(choice)
    .map(([name, value]) => {
      const text =
        value === null
          ? "null"
          : inner(definition(params[name]!)).kind === "Bool"
            ? String(value === "1")
            : JSON.stringify(value);
      return name + " is " + text;
    })
    .join(" and ");
