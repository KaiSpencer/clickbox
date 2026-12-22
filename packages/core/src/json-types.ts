import { Parser } from "@clickhouse/wasm-parser";
import * as Effect from "effect/Effect";
import { editorTokens, type EditorToken } from "./lexer.ts";

// The parser reads JSON(max_dynamic_paths = 8), but cannot write its arguments
// to the syntax tree. Parse the statement again with a placeholder of the same
// length, then put the arguments in the tree. The nodes have the shape that
// https://github.com/ClickHouse/ClickHouse/pull/121585 gives them. Delete this
// file once the parser package contains that change.
export const lacksJsonArguments = (error: string | undefined) =>
  !!error?.includes("'ASTObjectTypeArgument'");

type Tree = Record<string, unknown>;
type JsonType = {
  readonly name: string;
  readonly begin: number;
  readonly end: number;
  readonly args: readonly (readonly EditorToken[])[];
};

// Only for a statement that the parser accepts. Undefined if the arguments
// cannot be put back exactly.
export const parseJsonTypes = (sql: string): Effect.Effect<Tree | undefined> =>
  Effect.gen(function* () {
    const found = jsonTypes(yield* editorTokens(sql));
    // A cast has its type as text, which the tree can hold. Leave it as it is.
    const first = replace(sql, found);
    const types = first && found.filter((_, i) => first.places.has(i));
    const result =
      types && types.length < found.length ? replace(sql, types) : first;
    if (!types?.length || result?.places.size !== types.length)
      return undefined;
    for (const [i, place] of result.places) {
      const type = types[i]!;
      const children: Tree[] = [];
      for (const tokens of type.args) {
        const argument = yield* readArgument(sql, tokens);
        if (!argument) return undefined;
        children.push({ type: "ObjectTypeArgument", ...argument });
      }
      place.name = type.name;
      place.arguments = { type: "ExpressionList", children };
    }
    return result.tree;
  }).pipe(Effect.orElseSucceed(() => undefined));

// Every JSON(...) with arguments, without the ones nested in another.
function jsonTypes(tokens: readonly EditorToken[]) {
  const found: JsonType[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const start = tokens[i]!;
    if (
      !start.word ||
      !/^json$/i.test(start.text) ||
      tokens[i + 1]?.text !== "(" ||
      tokens[i + 2]?.text === ")"
    )
      continue;
    const args: EditorToken[][] = [[]];
    let depth = 1;
    for (i += 2; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.text === "(") depth++;
      if (token.text === ")" && !--depth) break;
      if (token.text === "," && depth === 1) args.push([]);
      else args.at(-1)!.push(token);
    }
    const end = tokens[i];
    if (end)
      found.push({ name: start.text, begin: start.begin, end: end.end, args });
  }
  return found;
}

function replace(sql: string, types: readonly JsonType[]) {
  let n = 0;
  let name: string;
  do name = "J" + (n++).toString(36).padStart(3, "0");
  while (sql.includes(name));
  const bytes = Buffer.from(sql);
  for (const [i, { begin, end }] of types.entries()) {
    const text = name + "(" + i;
    if (begin + text.length >= end) return undefined;
    bytes.fill(" ", begin, end);
    bytes.write(text, begin);
    bytes.write(")", end - 1);
  }
  const tree = Parser.parse(bytes.toString()).ast as Tree | undefined;
  if (!tree) return undefined;
  const places = new Map<number, Tree>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const node = value as Tree;
    if (node.type === "DataType" && node.name === name) {
      const list = node.arguments as { children: { value: Tree }[] };
      places.set(Number(list.children[0]!.value.value), node);
      return;
    }
    Object.values(node).forEach(visit);
  };
  visit(tree);
  return { tree, places };
}

const readArgument = Effect.fn("SQL.jsonArgument")(function* (
  sql: string,
  tokens: readonly EditorToken[],
) {
  const bytes = Buffer.from(sql);
  const source = (from: number, to = tokens.length) =>
    bytes.toString("utf8", tokens[from]?.begin, tokens[to - 1]?.end);
  const word = (i: number) =>
    tokens[i]?.word ? tokens[i].text.toUpperCase() : "";
  if (tokens[1]?.text === "=") {
    const parameter = expression(source(0));
    return parameter?.type === "Function" ? { parameter } : undefined;
  }
  if (word(0) === "SKIP") {
    if (word(1) === "REGEXP" && tokens.length === 3) {
      const skip_path_regexp = expression(source(2));
      return skip_path_regexp?.type === "Literal"
        ? { skip_path_regexp }
        : undefined;
    }
    const path = readPath(tokens, 1);
    return path?.end === tokens.length
      ? { skip_path: { type: "Identifier", name: path.name } }
      : undefined;
  }
  const path = readPath(tokens, 0);
  if (!path || path.end === tokens.length) return undefined;
  const data_type = yield* dataType(source(path.end));
  return (
    data_type && {
      path_with_type: {
        type: "ObjectTypedPathArgument",
        path: path.name,
        data_type,
      },
    }
  );
});

// a.b and `a.b` are the same path.
function readPath(tokens: readonly EditorToken[], start: number) {
  let end = start;
  let name = "";
  for (;;) {
    const token = tokens[end++];
    if (!token || !(token.word || /^[`"]/.test(token.text))) return undefined;
    // A word can also be a keyword, so quote it.
    const part = expression(token.word ? "`" + token.text + "`" : token.text);
    if (part?.type !== "Identifier") return undefined;
    name += String(part.name);
    if (tokens[end]?.text !== ".") return { name, end };
    name += ".";
    end++;
  }
}

function expression(sql: string) {
  const tree = Parser.parse("SELECT " + sql).ast as
    | {
        list_of_selects?: {
          children?: { select?: { children?: Tree[] } }[];
        };
      }
    | undefined;
  return tree?.list_of_selects?.children?.[0]?.select?.children?.[0];
}

const dataType = Effect.fn("SQL.jsonPathType")(function* (type: string) {
  const sql = "CREATE TABLE t (c " + type + ") ENGINE = Memory";
  const result = Parser.parse(sql);
  const tree = (
    lacksJsonArguments(result.ast_error)
      ? yield* parseJsonTypes(sql)
      : result.ast
  ) as
    | { columns_list?: { columns?: { children?: { data_type?: Tree }[] } } }
    | undefined;
  return tree?.columns_list?.columns?.children?.[0]?.data_type;
});
