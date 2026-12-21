export const initialBindings = { workspaceId: "7" };

const alias = (sql) => sql.match(/\bAS\s+(\w+)/i)?.[1];
// The result column app.ts reads: the first alias, or the first column.
export function readColumn(sql, columns) {
  const names = [...columns.keys()];
  const name = columns.has(alias(sql)) ? alias(sql) : names[0];
  return { name, index: names.indexOf(name) };
}
// The column that replaced `read` after an edit, for a one-click repair.
export function renamedColumn(sql, columns, read) {
  return columns.has(alias(sql)) ? alias(sql) : [...columns.keys()][read.index];
}

export function previewCode(inferred, vals, column) {
  const args = [];
  let variable = false;
  for (const [name, type] of inferred.paramTypes) {
    const value = vals[name];
    let literal;
    if (type === "string") literal = JSON.stringify(value);
    else if (type === "bigint" && /^-?\d+$/.test(value))
      literal = BigInt(value) + "n";
    else if (
      type === "number" &&
      value.trim() &&
      Number.isFinite(Number(value))
    )
      literal = String(Number(value));
    else if (type === "boolean" && /^(true|false)$/.test(value))
      literal = value;
    else variable = true;
    args.push("  " + name + ": " + literal);
  }
  const params = variable
    ? "params"
    : args.length
      ? "{\n" + args.join(",\n") + "\n}"
      : "{}";
  const call =
    inferred.kind === "command"
      ? "await query.execute(client, " + params + ");"
      : inferred.kind === "insert"
        ? "await query.insert(client, rows);"
        : "const rows = await query.run(client, " + params + ");";
  const code =
    'import query from "./query.sql";\n\n' +
    (variable
      ? "declare const params: Params;\n"
      : inferred.kind === "insert"
        ? "declare const rows: Row[];\n"
        : "") +
    call +
    (inferred.kind === "query" && column
      ? "\nconst values = rows.map((row) => row." + column + ");"
      : "");
  return code;
}
export function previewTypes(info) {
  const signature = (name, fields) => "type " + name + " = { " + fields + " }";
  return [
    info.params && signature("Params", info.params),
    info.row && signature("Row", info.row),
  ]
    .filter(Boolean)
    .join("\n");
}
