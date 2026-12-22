// ClickHouse error codes that describe the analyzed SQL or schema. Shared by
// native chDB and the browser engine so both report the same diagnostics.
const schemaErrors = new Map<number, string>([
  [12, "PARAMETER_OUT_OF_BOUND"],
  [16, "NO_SUCH_COLUMN_IN_TABLE"],
  [42, "NUMBER_OF_ARGUMENTS_DOESNT_MATCH"],
  [44, "ILLEGAL_COLUMN"],
  [46, "UNKNOWN_FUNCTION"],
  [47, "UNKNOWN_IDENTIFIER"],
  [43, "ILLEGAL_TYPE_OF_ARGUMENT"],
  [386, "NO_COMMON_TYPE"],
  [456, "UNKNOWN_QUERY_PARAMETER"],
  [50, "UNKNOWN_TYPE"],
  [53, "TYPE_MISMATCH"],
  [57, "TABLE_ALREADY_EXISTS"],
  [60, "UNKNOWN_TABLE"],
  [62, "SYNTAX_ERROR"],
  [81, "UNKNOWN_DATABASE"],
  [133, "AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS"],
  [179, "MULTIPLE_EXPRESSIONS_FOR_ALIAS"],
  [184, "ILLEGAL_AGGREGATION"],
  [215, "NOT_AN_AGGREGATE"],
] as const);
export const schemaReason = (code: number) => schemaErrors.get(code);
export const isSchemaReason = (reason: string) =>
  Array.from(schemaErrors.values()).some((name) => name === reason);
