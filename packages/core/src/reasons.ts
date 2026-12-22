// ClickHouse error codes that describe the analyzed SQL or schema. Shared by
// native chDB and the browser engine so both report the same diagnostics.
const schemaErrors = new Map<number, string>([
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
  [63, "UNKNOWN_AGGREGATE_FUNCTION"],
  [62, "SYNTAX_ERROR"],
  [81, "UNKNOWN_DATABASE"],
  [179, "MULTIPLE_EXPRESSIONS_FOR_ALIAS"],
  [184, "ILLEGAL_AGGREGATION"],
  [215, "NOT_AN_AGGREGATE"],
] as const);
// Failures that a sample value or the analysis limits can cause in a query that
// is correct for other values.
const valueErrors = new Map<number, string>([
  [6, "CANNOT_PARSE_TEXT"],
  [26, "CANNOT_PARSE_QUOTED_STRING"],
  [27, "CANNOT_PARSE_INPUT_ASSERTION_FAILED"],
  [32, "ATTEMPT_TO_READ_AFTER_EOF"],
  [33, "CANNOT_READ_ALL_DATA"],
  [36, "BAD_ARGUMENTS"],
  [38, "CANNOT_PARSE_DATE"],
  [41, "CANNOT_PARSE_DATETIME"],
  [69, "ARGUMENT_OUT_OF_BOUND"],
  [70, "CANNOT_CONVERT_TYPE"],
  [72, "CANNOT_PARSE_NUMBER"],
  [117, "INCORRECT_DATA"],
  [125, "INCORRECT_RESULT_OF_SCALAR_SUBQUERY"],
  [128, "TOO_LARGE_ARRAY_SIZE"],
  [130, "CANNOT_READ_ARRAY_FROM_TEXT"],
  [131, "TOO_LARGE_STRING_SIZE"],
  [135, "ZERO_ARRAY_OR_TUPLE_INDEX"],
  [153, "ILLEGAL_DIVISION"],
  [158, "TOO_MANY_ROWS"],
  [159, "TIMEOUT_EXCEEDED"],
  [190, "SIZES_OF_ARRAYS_DONT_MATCH"],
  [223, "UNEXPECTED_AST_STRUCTURE"],
  [241, "MEMORY_LIMIT_EXCEEDED"],
  [307, "TOO_MANY_BYTES"],
  [321, "VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE"],
  [349, "CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN"],
  [376, "CANNOT_PARSE_UUID"],
  [407, "DECIMAL_OVERFLOW"],
  [427, "CANNOT_COMPILE_REGEXP"],
  [441, "CANNOT_PARSE_DOMAIN_VALUE_FROM_STRING"],
  [467, "CANNOT_PARSE_BOOL"],
  [675, "CANNOT_PARSE_IPV4"],
  [676, "CANNOT_PARSE_IPV6"],
  [691, "UNKNOWN_ELEMENT_OF_ENUM"],
]);
export const schemaReason = (code: number) => schemaErrors.get(code);
export const errorReason = (code: number) =>
  schemaErrors.get(code) ?? valueErrors.get(code);
export const isValueReason = (reason: string) =>
  Array.from(valueErrors.values()).includes(reason);
export const isSchemaReason = (reason: string) =>
  Array.from(schemaErrors.values()).some((name) => name === reason);
