import type { MigrationSteps } from "./source.ts";

// What a migration can create, and which statement creates it. Code that asks
// either question asks it here, so that a new kind of statement does not compile
// until somebody decides, and no check skips it.

type Kind = MigrationSteps[number]["kind"];
/** "view" is an ordinary view. */
export type ObjectKind = "table" | "view" | "materialized view" | "dictionary";

const created = {
  create: "table",
  view: "materialized view",
  ordinaryView: "view",
  dictionary: "dictionary",
  // Gives an object another name, which is not the target.
  renameTable: undefined,
  exchangeTables: undefined,
  // Can have several actions, and none creates an object.
  alter: undefined,
  insert: undefined,
  addColumn: undefined,
  dropColumn: undefined,
  modifyColumn: undefined,
  renameColumn: undefined,
  commentColumn: undefined,
  modifyCodec: undefined,
  modifyColumnTTL: undefined,
  removeColumnTTL: undefined,
  modifyTTL: undefined,
  removeTTL: undefined,
  modifyComment: undefined,
  modifySetting: undefined,
  resetSetting: undefined,
  addIndex: undefined,
  dropIndex: undefined,
  addProjection: undefined,
  dropProjection: undefined,
  materializeProjection: undefined,
  clearProjection: undefined,
  modifyQuery: undefined,
  modifyRefresh: undefined,
  dropTable: undefined,
  dropView: undefined,
  dropDictionary: undefined,
} as const satisfies { readonly [K in Kind]: ObjectKind | undefined };

type Creating<O extends ObjectKind> = {
  [K in Kind]: (typeof created)[K] extends O ? K : never;
}[Kind];

/** What a statement of this kind creates under the name of its target. */
export const createdBy = (kind: string | undefined): ObjectKind | undefined =>
  (created as { readonly [kind: string]: ObjectKind | undefined })[kind ?? ""];

/** Whether a statement creates one of these, or any object if none is given. */
export const creates = <
  S extends { readonly kind?: Kind | undefined },
  O extends ObjectKind = ObjectKind,
>(
  step: S,
  ...objects: readonly O[]
): step is Extract<S, { readonly kind: Creating<O> }> => {
  const object = createdBy(step.kind);
  return (
    object !== undefined &&
    (!objects.length || (objects as readonly ObjectKind[]).includes(object))
  );
};

/** The object that has this engine, in a snapshot or a list of managed objects. */
export const objectOf = (engine: string | undefined): ObjectKind =>
  engine === "MaterializedView"
    ? "materialized view"
    : engine === "View"
      ? "view"
      : engine === "Dictionary"
        ? "dictionary"
        : "table";
