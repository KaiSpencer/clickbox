// The parser's syntax tree has no types, so each value is checked where it is
// read. Keep this file independent of Effect for the Node preload.
export type Node = Readonly<Record<string, unknown>>;
export const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);
export const node = (value: unknown): Node => (isNode(value) ? value : {});
export const text = (value: unknown) =>
  typeof value === "string" ? value : "";
export const children = (value: unknown): readonly Node[] => {
  const list = node(value).children;
  return Array.isArray(list) ? list.filter(isNode) : [];
};
