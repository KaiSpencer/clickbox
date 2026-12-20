export const initialBindings = { workspaceId: "7" };

export function previewCode(inferred, vals) {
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
    call;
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
