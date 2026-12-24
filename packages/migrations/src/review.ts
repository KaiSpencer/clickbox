import { type Reviewed, type SingleStep, singleSteps } from "./model.ts";
import type { MigrationSteps } from "./source.ts";
import { securityNote } from "./view-security.ts";
import { noDelete, type ViewEdges } from "./validate.ts";

function warning(step: SingleStep, reviewed: Reviewed) {
  const { kind, path } = step;
  const replacing = reviewed.replacing.get(path)?.does;
  const ordinary = reviewed.ordinary.get(path);
  // Also after DROP VIEW, so that a change is named wherever it happens.
  const security =
    ordinary?.runs &&
    securityNote(
      step.target,
      ordinary.runs.from,
      ordinary.runs.to,
      ordinary.reads?.tables ?? [],
    );
  const unseen = [...(reviewed.unseen.get(path) ?? [])];
  if (kind === "dictionary")
    return `${reviewed.replacedDictionaries.has(path) ? "ClickHouse has to load the dictionary again. While its source is down, inserts and queries that use it fail. Stored rows keep the values that were looked up when they were inserted. " : ""}Clickbox has not contacted the source. To test it after applying, run SYSTEM RELOAD DICTIONARY ${step.target}.`;
  if (kind === "dropDictionary" && !reviewed.absent.has(path))
    return "Queries that use the dictionary fail until it exists again.";
  if (reviewed.storedDrops.has(path))
    return "The view keeps its own rows, and ClickHouse deletes them with it.";
  return reviewed.absent.has(path)
    ? /(Index|Projection)$/.test(kind)
      ? "Nothing to change, so Clickbox records the statement without running it."
      : "Nothing to drop. No earlier migration has this, so Clickbox records the statement without running it."
    : ordinary && kind === "dropView"
      ? "Queries that read the view fail until it exists again."
      : replacing === "drop"
        ? "The table keeps the rows of the last refresh."
        : kind === "dropView" && reviewed.refreshing.has(path)
          ? "The view stops adding rows to its table. Existing rows remain."
          : kind === "dropView"
            ? "Pause ingestion before dropping the view. Inserts before replacement will be missing from the destination."
            : kind === "renameTable"
              ? "Existing references to the old name will break."
              : kind === "exchangeTables"
                ? "The two tables swap names. Views and queries follow the names, not the rows. Pause writes to both tables and wait for running inserts, because their rows stay in the table they started with."
                : kind === "dropTable" || kind === "dropColumn"
                  ? "Stored values will be lost."
                  : kind === "modifyColumn"
                    ? reviewed.rewrites.has(path)
                      ? "This change may rewrite stored data."
                      : "Historical rows without stored values can read differently."
                    : [
                        ...(reviewed.expiring.has(path)
                          ? [
                              kind === "modifyTTL"
                                ? "ClickHouse applies the TTL to stored rows at once and deletes those that have expired."
                                : kind === "modifySetting"
                                  ? "Changing a setting of a Memory table deletes the rows beyond its limits at once."
                                  : "ClickHouse replaces expired values with the column's default.",
                            ]
                          : []),
                        ...(ordinary?.replaces
                          ? ["Queries that read the view get the new result."]
                          : []),
                        ...(security ? [security] : []),
                        ...(unseen.length
                          ? [
                              `${ordinary ? "If this query returns new columns, views with SELECT * do not show them." : "A view with SELECT * keeps the columns it was created with."} To show new ones, replace ${unseen.join(", ")} with CREATE OR REPLACE VIEW, each after the views that it reads.`,
                            ]
                          : []),
                        ...(kind === "removeTTL" || kind === "removeColumnTTL"
                          ? [
                              `${kind === "removeTTL" ? "The rows" : "The values"} no longer expire. What has expired stays deleted.`,
                            ]
                          : []),
                        ...(kind === "addIndex"
                          ? [
                              "The index covers only new and merged rows. Run MATERIALIZE INDEX to index the others.",
                            ]
                          : []),
                        ...(kind === "modifyCodec"
                          ? ["The codec covers only new and merged rows."]
                          : []),
                        ...(replacing === "create" && step.kind === "view"
                          ? [
                              `Each refresh deletes all rows in ${step.destination} and replaces them with the result of this query.`,
                              ...(reviewed.refreshing.get(path)
                                ? [
                                    "ClickHouse runs it as soon as it creates the view. Write EMPTY before AS to wait for the schedule.",
                                  ]
                                : []),
                            ]
                          : []),
                        ...(replacing === "append"
                          ? [
                              "Existing rows remain, and each refresh adds to them.",
                            ]
                          : []),
                        ...(replacing === "change"
                          ? [
                              kind === "modifyQuery"
                                ? "The next refresh replaces the rows using the new query."
                                : "The view follows the new schedule from now on, and each refresh still replaces all rows.",
                            ]
                          : []),
                        ...(reviewed.refreshing.get(path) &&
                        replacing !== "create"
                          ? [
                              "ClickHouse runs this query as soon as it creates the view, and adds the rows to its table. Write EMPTY before AS to wait for the schedule.",
                            ]
                          : []),
                        ...(kind === "modifyRefresh" && !replacing
                          ? [
                              "The view follows the new schedule from now on. Existing rows remain unchanged.",
                            ]
                          : []),
                        ...(kind === "modifyQuery" &&
                        reviewed.refreshing.has(path) &&
                        !replacing
                          ? [
                              "The next refresh uses the new query. Existing rows remain unchanged.",
                            ]
                          : []),
                        ...(kind === "modifyQuery" &&
                        !reviewed.refreshing.has(path)
                          ? [
                              "Only rows inserted later use the new query. Existing results remain unchanged.",
                            ]
                          : []),
                        ...(kind === "dropIndex"
                          ? ["Queries may be slower without the index."]
                          : []),
                      ].join(" ") || undefined;
}

/**
 * What a reviewer should know about one statement. This needs only the SQL and
 * what `validateDeployment` found, so it works without a server.
 */
export function review(
  step: MigrationSteps[number],
  views: ReadonlyMap<string, ViewEdges> & Reviewed,
) {
  const view = views.get(step.path);
  return {
    warnings: [
      ...new Set(singleSteps([step]).map((s) => warning(s, views))),
      ...(views.notes.get(step.path) ?? []),
      ...(views.undeletable.has(step.path) ? [noDelete(step.target)] : []),
    ].filter((text) => text !== undefined),
    backfill:
      // No backfill can write to a view.
      view && !view.refresh && step.kind !== "storedView"
        ? {
            source: view.source,
            destination: view.destination,
            message:
              "Existing rows are not processed by this view. Review historical coverage before backfilling.",
          }
        : undefined,
  };
}
