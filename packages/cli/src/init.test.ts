import { test, expect } from "vitest";
import { parse } from "jsonc-parser";
import { configure } from "./init.ts";

test("preserves comments, other mappers and restricted SQL scopes", () => {
  const input = `{
 // keep this
 "compilerOptions":{"strict": true},
 "include":["src/**/*.ts"],
 "contentMappers":[{"package":"other","extensions":[".md"]}],
 }`;
  const output = configure(input);
  expect(output).toContain("// keep this");
  expect(parse(output)).toEqual({
    ...parse(input),
    contentMappers: [
      ...parse(input).contentMappers,
      { package: "@clickbox/cli", extensions: [".sql"] },
    ],
  });
  expect(configure(output)).toBe(output);
});
test.each([
  '{"files":[]}',
  '{"references":[]}',
  '{"extends":"../tsconfig.json"}',
  '{"contentMappers":[{"package":"other","extensions":[".sql"]}]}',
  "{broken",
])("leaves ambiguous configuration alone %s", (source) => {
  expect(() => configure(source)).toThrow();
});
