import { expect, test } from "vitest";
import { range, Report } from "./report.ts";

test("converts parser byte offsets to one-based UTF-16 ranges", () => {
  const prefix = "-- é\r\nSELECT 🚀 ";
  const start = Buffer.byteLength(prefix);
  expect(range(prefix + "é", { start, length: 2 })).toEqual({
    start: { line: 2, column: 11 },
    end: { line: 2, column: 12 },
  });
  expect(range("", { start: 0, length: 0 })).toEqual({
    start: { line: 1, column: 1 },
    end: { line: 1, column: 1 },
  });
});

test("keeps notes apart from errors and the exit code", () => {
  const report = new Report();
  report.checked = 1;
  expect(report.text()).toBe("0 errors, 1 file checked");
  expect(JSON.parse(JSON.stringify(report))).not.toHaveProperty("notes");

  report.notes = null;
  expect(report.text()).toBe(
    "Could not work out performance notes\n0 errors, 1 file checked",
  );
  expect(JSON.parse(JSON.stringify(report)).notes).toBeNull();

  report.notes = [];
  expect(report.text()).toBe("0 errors, 0 notes, 1 file checked");

  const sql = "SELECT 'é' FROM a WHERE b = 1";
  const begin = Buffer.byteLength("SELECT 'é' FROM a WHERE ");
  report.note(
    {
      code: "sorting-key",
      table: "a",
      message: "Unused.",
      span: { begin, end: begin + 1 },
    },
    "a.sql",
    sql,
  );
  expect(report.text()).toBe(
    "a.sql:1:25 note sorting-key Unused.\n0 errors, 1 note, 1 file checked",
  );
  expect(report).toMatchObject({ status: 0, errors: 0, diagnostics: [] });
});
