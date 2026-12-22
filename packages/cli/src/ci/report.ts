// Most important first. Reviewers read from the top.
export const reviewKinds = [
  "data-loss",
  "rewrite",
  "backfill",
  "contract",
  "view",
  "deploy",
] as const;
type ReviewKind = (typeof reviewKinds)[number];

export type Finding = {
  kind: "migration" | "history" | "query" | ReviewKind;
  /** The file, migration or object that this is about. */
  subject: string;
  message: string;
  /** Text from an engine or from the project. */
  details?: string[];
  /** The base commit has the same problem. */
  existing?: true;
};
export type Report = {
  version: 1;
  base: string;
  problems: Finding[];
  reviews: Finding[];
  /** Objects whose definition changed, or null without a comparison. */
  schema: { name: string; status: string }[] | null;
  queries: { checked: number; added: number; removed: number; changed: number };
  /** Parts without a result. `failed` ones make the run incomplete. */
  unchecked: { part: string; reason: string; failed: boolean }[];
};

export const status = (report: Report, failOn: readonly string[]) =>
  report.unchecked.some((u) => u.failed)
    ? 2
    : report.problems.length ||
        report.reviews.some((r) => failOn.includes(r.kind))
      ? 1
      : 0;

const limit = (text: string) =>
  text.length > 300 ? text.slice(0, 300) + "…" : text;
// Names and engine messages come from the branch. A code span cannot hold
// links, HTML or mentions, once it has no backticks or line breaks.
const code = (text: string) =>
  "`" + limit(text.replace(/[`\s]+/g, " ").trim()) + "`";
// Our own sentences, which can contain names from the branch. GitHub turns
// addresses into links even without markup, so names and paths become code.
const prose = (text: string) =>
  text
    .replace(/[^\p{L}\p{N} .,:;'()/→_-]/gu, " ")
    .trim()
    .split(/ +/)
    .map((word) => {
      const name = word.replace(/[.,:;)]+$/, "");
      return /[.:/_]/.test(name) ? code(name) + word.slice(name.length) : word;
    })
    .join(" ");
const count = (n: number, one: string, many = one + "s") =>
  n + " " + (n === 1 ? one : many);

const labels: Record<string, string> = {
  "data-loss": "Data loss",
  rewrite: "Rewrite",
  backfill: "Backfill",
  contract: "Changed types",
  view: "View",
  deploy: "Deployment",
};
// Keep the report well below the size GitHub accepts.
const shown = 30;
function list(findings: readonly Finding[]) {
  const lines = findings.slice(0, shown).flatMap((f) => [
    "- " +
      (labels[f.kind] ? "**" + labels[f.kind] + ":** " : "") +
      code(f.subject) +
      // A message continues the subject or is a sentence of its own.
      (/^\p{Lu}/u.test(f.message) ? ": " : " ") +
      prose(f.message),
    ...(f.details ?? []).slice(0, 10).map((d) => "  - " + code(d)),
    ...((f.details?.length ?? 0) > 10
      ? ["  - and " + (f.details!.length - 10) + " more"]
      : []),
  ]);
  if (findings.length > shown)
    lines.push("- and " + (findings.length - shown) + " more");
  return lines;
}

export function markdown(report: Report) {
  const { problems, reviews, schema, queries, unchecked } = report;
  const caused = problems.filter((p) => !p.existing);
  const existing = problems.filter((p) => p.existing);
  const failed = unchecked.some((u) => u.failed);
  const verdict = [
    ...(problems.length ? [count(problems.length, "problem")] : []),
    ...(reviews.length ? [count(reviews.length, "thing") + " to review"] : []),
  ].join(", ");
  const names = (status: string, verb: string) => {
    const all = (schema ?? []).filter((o) => o.status === status);
    return all.length
      ? [
          verb +
            " " +
            all
              .slice(0, 8)
              .map((o) => code(o.name))
              .join(", ") +
            (all.length > 8 ? " and " + (all.length - 8) + " more" : "") +
            ".",
        ]
      : [];
  };
  const counts = [
    ...(queries.changed ? [queries.changed + " with changed types"] : []),
    ...(queries.added ? [queries.added + " new"] : []),
    ...(queries.removed ? [queries.removed + " removed"] : []),
  ];
  const section = (title: string, findings: readonly Finding[]) =>
    findings.length ? ["", "**" + title + "**", "", ...list(findings)] : [];
  return [
    "## Clickbox: " +
      (verdict ||
        (failed ? "could not check everything" : "no problems found")),
    "",
    [
      ...names("added", "Adds"),
      ...names("changed", "Changes"),
      ...names("removed", "Removes"),
      ...(schema?.length === 0 ? ["No schema changes."] : []),
      count(queries.checked, "query", "queries") +
        " checked" +
        (counts.length ? ", " + counts.join(", ") : "") +
        ".",
    ].join(" "),
    ...section("❌ Must fix", caused),
    ...section("❌ Already broken before this change", existing),
    ...section(
      "⚠️ Review before deploying",
      reviews.toSorted(
        (a, b) =>
          reviewKinds.indexOf(a.kind as ReviewKind) -
          reviewKinds.indexOf(b.kind as ReviewKind),
      ),
    ),
    ...(unchecked.length
      ? [
          "",
          "**Not checked**",
          "",
          ...unchecked.map((u) => "- " + u.part + ": " + code(u.reason)),
        ]
      : []),
    "",
    "Compared with " +
      code(report.base.slice(0, 8)) +
      " without connecting to a database.",
  ].join("\n");
}
