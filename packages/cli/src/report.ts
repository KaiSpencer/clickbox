import type { AnalysisDiagnostic } from "@clickbox/analyzer/diagnostics";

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
  get status() {
    return this.diagnostics.some((d) => d.code.startsWith("CB3"))
      ? 2
      : this.errors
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
    lines.push(
      this.errors +
        (this.errors === 1 ? " error, " : " errors, ") +
        this.checked +
        (this.checked === 1 ? " file checked" : " files checked") +
        (this.mode ? " (" + this.mode + ")" : ""),
    );
    return lines.join("\n");
  }
}
