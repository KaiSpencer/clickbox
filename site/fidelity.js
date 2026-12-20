// Whether a planned statement behaves on the browser's Memory tables as it
// would on MergeTree. `site/engine.test.mjs` pins every Executable row.
const executable = (reason) => ({ class: "Executable", reason });
const preview = (reason) => ({ class: "Preview only", reason });

export function sandboxClass(change, words = []) {
  const defaulted = words.includes("DEFAULT");
  switch (change.kind) {
    case "create":
      return executable(
        "Runs as a Memory table here. The storage clause is not replayed in the browser, and ClickHouse adds its default settings to the stored definition.",
      );
    case "addColumn":
      return defaulted
        ? preview(
            "Existing rows here would read the type's empty value, not the declared default.",
          )
        : executable(
            "Existing rows read the type's empty value, as they do on MergeTree.",
          );
    case "modifyColumn":
      return change.dataImpact === "rewrite" && !defaulted
        ? executable(
            "Lossless integer widening. Values are cast on read here, with no rewrite. MergeTree rewrites the column.",
          )
        : preview(
            "A changed default affects only later inserts here. On MergeTree, rows without a stored value read the new default.",
          );
    case "renameColumn":
      return preview(
        "Existing rows here would read empty values under the new name. MergeTree keeps the values.",
      );
    case "dropColumn":
      return preview(
        "Values here would survive and reappear if the column were added again. MergeTree destroys them.",
      );
    case "renameTable":
    case "dropTable":
      return executable("Behaves as on MergeTree.");
    case "view":
      return executable(
        "Pushes rows on insert as on MergeTree. This engine does not check dependencies on later changes.",
      );
    case "dropView":
      return executable("Behaves as on MergeTree.");
    default:
      return preview("Not replayed in the browser.");
  }
}
