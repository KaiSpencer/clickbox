import { DatabaseError, isSchemaReason, refusedSetting } from "@clickbox/core";
import { SqlSyntaxError } from "@clickbox/core/parser";
import { InvalidMigration } from "@clickbox/migrations/changes";
import * as Schema from "effect/Schema";
import { InvalidQuery } from "./index.ts";

export interface AnalysisDiagnostic {
  code: "CB1001" | "CB1002" | "CB1003" | "CB2001" | "CB3001" | "CB3002";
  message: string;
  span?: { start: number; length: number };
}

export function diagnostic(error: unknown): AnalysisDiagnostic {
  if (error instanceof SqlSyntaxError) {
    const { message, start, length } = error;
    return { code: "CB1001", message, span: { start, length } };
  }
  if (error instanceof InvalidQuery) {
    const cause = error.cause;
    return {
      code: error.schema ? "CB1003" : "CB1002",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }
  if (error instanceof Schema.SchemaError)
    return { code: "CB1002", message: error.message };
  if (error instanceof DatabaseError) {
    const refused = refusedSetting(error);
    return {
      code: error.reason && isSchemaReason(error.reason) ? "CB1003" : "CB3002",
      message:
        (error.reason ?? "Database unavailable") +
        (error.identifier === undefined ? "" : " " + error.identifier) +
        (refused ? ". " + refused : ""),
    };
  }
  if (error instanceof InvalidMigration)
    return { code: "CB2001", message: error.message };
  return {
    code: "CB3002",
    message: "Could not initialize or run SQL analysis",
  };
}
