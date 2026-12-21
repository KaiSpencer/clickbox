import type { Request } from "./Worker.ts";
type Operations = {
  state: () => unknown;
  impact: (data: Extract<Request, { files: unknown }>) => unknown;
  annotate: (data: Extract<Request, { action: "annotate" }>) => unknown;
  batch: (sql: string, restart?: boolean) => unknown;
  run: (sql: string, bindings: Record<string, string>) => unknown;
  infer: (sql: string, code?: string) => unknown;
  lookup: (sql: string, method: "hover" | "completion", at: number) => unknown;
};

export function dispatch(operations: Operations, data: Request) {
  if (
    ("sql" in data && data.sql.length > 4096) ||
    ("code" in data && (data.code?.length ?? 0) > 4096)
  )
    throw Error("Keep demo files under 4,096 characters.");
  if (!("action" in data))
    return "method" in data
      ? operations.lookup(data.sql, data.method, data.at)
      : operations.infer(data.sql, data.code);
  switch (data.action) {
    case "state":
      return operations.state();
    case "impact":
      return operations.impact(data);
    case "annotate":
      return operations.annotate(data);
    case "batch":
      return operations.batch(data.sql, data.restart);
    case "run":
      return operations.run(data.sql, data.bindings);
  }
}
