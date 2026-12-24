import { ClickHouseError } from "@clickhouse/client";
import { expect, test } from "vitest";
import { driverError } from "./driver.ts";

const rejected = (message: string) => () =>
  driverError(
    new ClickHouseError({
      message,
      code: "452",
      type: "SETTING_CONSTRAINT_VIOLATION",
    }),
  );

test("blames the account only for settings that it may not change", () => {
  expect(rejected("Setting limit should not be changed")).toThrow(
    /^ClickHouse rejected the query\. This account may not change the setting limit$/,
  );
  // The message can quote a value.
  expect(
    rejected(
      "Setting log_comment shouldn't be 'Setting 'enable_analyzer' cannot be disabled'",
    ),
  ).toThrow(/This account may not change the setting log_comment$/);
  // From 26.9.
  expect(
    rejected(
      "Setting 'enable_analyzer' cannot be disabled: the analyzer is mandatory since v26.9",
    ),
  ).toThrow(
    /^ClickHouse rejected the query\. The server does not allow turning off the setting enable_analyzer$/,
  );
});
