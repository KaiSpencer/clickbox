// A type without LowCardinality at any depth. Quoted labels and names stay.
export const plainDeep = (type: string): string => {
  const kept: boolean[] = [];
  return type.replace(
    /'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.)*`|\bLowCardinality\(|[()]/gs,
    (token) => {
      if (token === ")") return (kept.pop() ?? true) ? token : "";
      if (!token.endsWith("(")) return token;
      kept.push(token === "(");
      return token === "(" ? token : "";
    },
  );
};
// The declared type of a state, without what does not change its content:
// LowCardinality, and an argument of count.
export const stateType = (type: string) =>
  plainDeep(type).replace(
    /^(AggregateFunction\(count), (?!.*Nullable).*\)$/s,
    "$1)",
  );
