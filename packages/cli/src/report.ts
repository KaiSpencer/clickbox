import { DatabaseError, connectionHint } from "@clickbox/core";
import type { AnalysisDiagnostic } from "@clickbox/analyzer/diagnostics";
import type { PerformanceNote } from "@clickbox/analyzer/performance";
import { advice, type Stray } from "@clickbox/migrations/encoding";

// The driver rejects a bad URL before any request is sent.
export const connectionMessage = (error: unknown) =>
  error instanceof DatabaseError && error.operation === "connect"
    ? "Cannot use CLICKBOX_URL. " +
      (connectionHint(error.cause) ?? "Check its format and parameters.")
    : undefined;

export function range(
  sql: string,
  span: NonNullable<AnalysisDiagnostic["span"]>,
) {
  const bytes = Buffer.from(sql);
  function position(at: number) {
    const lines = bytes.toString("utf8", 0, at).split(/\r\n?|\n/);
    return { line: lines.length, column: lines.at(-1)!.length + 1 };
  }
  return {
    start: position(span.start),
    end: position(span.start + span.length),
  };
}

export class Report {
  source?: string;
  impact?: import("@clickbox/analyzer/impact").Impact;
  #strict = false;
  set strict(value: boolean) {
    this.#strict = value;
  }
  readonly version = 1;
  mode: "offline" | "live" | null = null;
  project: string | null = null;
  checked = 0;
  errors = 0;
  diagnostics: Array<
    Omit<AnalysisDiagnostic, "span"> & {
      severity: "error";
      file?: string;
      range?: ReturnType<typeof range>;
    }
  > = [];
  // Present with --performance only. Null until every query has been judged.
  // Notes are advice, so they are kept apart from errors and never fail a run.
  notes?: Array<
    Pick<PerformanceNote, "code" | "message" | "table"> & {
      file: string;
      range: ReturnType<typeof range>;
    }
  > | null;
  /** Present if there are any. They never fail a run either. */
  warnings?: readonly Stray[];
  note(
    { code, message, table, span }: PerformanceNote,
    file: string,
    sql: string,
  ) {
    (this.notes ??= []).push({
      code,
      message,
      file,
      table,
      range: range(sql, { start: span.begin, length: span.end - span.begin }),
    });
  }
  add(
    { code, message, span }: AnalysisDiagnostic,
    file?: string,
    sql?: string,
  ) {
    this.errors++;
    this.diagnostics.push({
      code,
      message,
      severity: "error",
      file,
      range: span && sql !== undefined ? range(sql, span) : undefined,
    });
  }
  // A limitation that the change touches is a failed analysis, not a pass.
  assess(impact: NonNullable<Report["impact"]>) {
    this.impact = impact;
    for (const message of impact.limitations)
      this.add({ code: "CB3002", message });
  }
  get status() {
    return this.impact?.limitations.length ||
      this.diagnostics.some((d) => d.code.startsWith("CB3"))
      ? 2
      : this.errors || (this.#strict && this.impact?.summary.changed)
        ? 1
        : 0;
  }
  text() {
    const lines = this.diagnostics.map(({ file, range, code, message }) => {
      const loc = range
        ? ":" + range.start.line + ":" + range.start.column
        : "";
      return [file ? file + loc : "", "error", code, message]
        .filter(Boolean)
        .join(" ");
    });
    for (const { file, range, code, message } of this.notes ?? [])
      lines.push(
        `${file}:${range.start.line}:${range.start.column} note ${code} ${message}`,
      );
    if (this.notes === null) lines.push("Could not work out performance notes");
    for (const { file, line, column, message } of this.warnings ?? [])
      lines.push(`${file}:${line}:${column} warning ${message}`);
    if (this.warnings) lines.push(advice);
    if (this.source)
      lines.unshift(
        this.impact ? this.impact.base + " → " + this.source : this.source,
      );
    if (this.impact) {
      const { objects, contracts, views, summary } = this.impact;
      if (this.#strict && summary.changed)
        lines.push("--fail-on-change rejected changed contracts");
      for (const name of this.impact.columnsOnly)
        lines.push(name + " columns only (replication unverified)");
      for (const o of objects) {
        lines.push(o.name + " " + o.status);
        for (const c of o.columns)
          lines.push(
            "  " +
              c.column +
              " " +
              (c.before ?? "absent") +
              " → " +
              (c.after ?? "absent") +
              (c.before === c.after
                ? " (position " + c.from + " → " + c.to + ")"
                : ""),
          );
      }
      for (const c of contracts) {
        if (c.status === "unchanged") continue;
        lines.push(c.status + " " + c.file);
        if (c.before.error) lines.push("  baseline " + c.before.error.message);
        for (const key of ["params", "row"] as const) {
          const left = c.before[key],
            right = c.after[key];
          if (!left || !right) continue;
          for (const name of new Set([...left, ...right].map((f) => f.name))) {
            const a = left.find((f) => f.name === name),
              b = right.find((f) => f.name === name);
            if (a?.sql === b?.sql) continue;
            lines.push(
              "  " +
                key +
                "." +
                name +
                " " +
                (a ? a.sql + " (" + a.ts + ")" : "absent") +
                " → " +
                (b ? b.sql + " (" + b.ts + ")" : "absent"),
            );
          }
        }
      }
      for (const v of views) {
        const edge = v.after ?? v.before!;
        lines.push(
          "view " +
            v.name +
            " (" +
            edge.source +
            " → " +
            edge.destination +
            ")",
          ...edge.review.map((r) => "  Review " + r),
        );
      }
      lines.push(
        summary.changed +
          " changed, " +
          summary.broken +
          " broken, " +
          summary.fixed +
          " fixed, " +
          summary.views +
          " affected views",
      );
    }
    lines.push(
      this.errors +
        (this.errors === 1 ? " error, " : " errors, ") +
        (this.notes
          ? this.notes.length +
            (this.notes.length === 1 ? " note, " : " notes, ")
          : "") +
        this.checked +
        (this.checked === 1 ? " file checked" : " files checked") +
        (this.mode ? " (" + this.mode + ")" : ""),
    );
    return lines.join("\n");
  }
}
