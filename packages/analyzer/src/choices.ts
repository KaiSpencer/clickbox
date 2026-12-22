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

// ClickHouse skips the branch of an if() that a constant rules out, so one
// DESCRIBE hides the mistakes in the others. List every value that an Enum or
// Bool parameter can have where it decides an if(), multiIf() or CASE WHEN.
// CASE x WHEN checks all of its branches.
export function findChoices(tree: unknown, params: Fields) {
  // By name only. Scopes can hide some of these, and those only add checks.
  const named = new Map<string, Node[]>();
  const conditions: unknown[] = [];
  // A name that is only declared, as in WITH {p} AS name.
  const declared = new Set<unknown>();
  const calls: Node[] = [];
  function collect(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (isNode(value)) {
      const name = value.type === "WithElement" ? value.name : value.alias;
      if (typeof name === "string")
        named.set(name, [...(named.get(name) ?? []), value]);
      if (value.type === "SelectQuery" && isNode(value.with))
        for (const item of value.with.children as unknown[])
          if (isNode(item) && item.type === "QueryParameter")
            declared.add(item);
      if (value.type === "Function") {
        calls.push(value);
        const list = args(value);
        if (/^(?:if|multiif)$/i.test(String(value.name)))
          conditions.push(
            ...list.filter((_, i) => i % 2 === 0 && i < list.length - 1),
          );
      }
    }
    Object.values(value).forEach(collect);
  }
  collect(tree);
  // The arguments of a lambda that WITH names stand for what a call passes.
  for (const call of calls)
    for (const target of named.get(String(call.name)) ?? []) {
      if (target.type !== "Function" || target.name !== "lambda") continue;
      const [names] = args(target);
      for (const [i, name] of (isNode(names) ? args(names) : []).entries()) {
        const value = args(call)[i];
        if (isNode(name) && isNode(value))
          named.set(String(name.name), [
            ...(named.get(String(name.name)) ?? []),
            value,
          ]);
      }
    }

  // Follow aliases and CTEs. `names` are the literals that the node is compared
  // with, when it is compared with nothing else.
  function walk(
    root: unknown,
    found: (parameter: string, names?: string[]) => void,
  ) {
    const seen = new Set<Node>();
    function visit(value: unknown, names?: string[]) {
      if (!value || typeof value !== "object" || declared.has(value)) return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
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
        for (const name of new Set([node.name, ...parts]))
          for (const target of named.get(String(name)) ?? []) {
            if (
              target.type === "QueryParameter" ||
              target.type === "Identifier"
            ) {
              if (target !== node && !seen.has(target)) {
                // The same alias can be compared with other names later.
                seen.add(target);
                if (target.type === "QueryParameter")
                  found(String(target.name), names);
                else visit(target, names);
                seen.delete(target);
              }
            } else if (!seen.has(target)) {
              seen.add(target);
              visit(target);
            }
          }
      }
      const fn =
        node.type === "Function" ? String(node.name).toLowerCase() : "";
      const list = args(node);
      if (/^is(?:not)?null$/.test(fn)) return visit(list[0], []);
      if (
        list.length === 2 &&
        /^(?:(?:not)?equals|is(?:not)?distinctfrom|(?:not)?in)$/.test(fn)
      ) {
        visit(list[0], literalNames(list[1]));
        visit(list[1], literalNames(list[0]));
        return;
      }
      for (const child of Object.values(node)) visit(child);
    }
    visit(root);
  }

  const deciding = new Set<string>();
  walk(conditions, (name) => {
    const { kind } = inner(definition(params[name]!));
    if (kind === "Enum" || kind === "Bool") deciding.add(name);
  });
  // The names that each parameter is compared with anywhere in the query.
  // `undefined` means that any of them could matter.
  const used = new Map<string, Set<string> | undefined>();
  const anyName = Object.values(params).includes("Identifier");
  walk(tree, (name, names) => {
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
    // The names that nothing is compared with all behave alike, so keep one.
    const other = names.find((item) => !compared?.has(item));
    const list: (string | null)[] =
      kind === "Bool"
        ? ["0", "1"]
        : names.filter(
            (item) => !compared || compared.has(item) || item === other,
          );
    values.set(name, type.kind === "Nullable" ? [...list, null] : list);
  }
  return values;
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
