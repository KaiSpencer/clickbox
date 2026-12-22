import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { HtmlServer } from "@effect/ui/html";
import { route } from "./playground/navigation.ts";
import { Chapters } from "./playground/Chapters.ts";
import { matches } from "./Search.ts";
import { typedCode } from "./TypedCode.ts";
import { makeClient } from "./services/Worker.ts";

it.effect("renders chapter links before hydration", () =>
  Effect.gen(function* () {
    const result = yield* HtmlServer.renderToHtml(
      Chapters,
      {},
      { static: true },
    );
    expect(result.failures).toEqual([]);
    expect(result.model?.demo).toBe("queries");
    expect(result.html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(result.html).toContain("SQL schema &amp; migrations");
  }),
);
it("keeps legacy impact links and normalises unknown chapters", () => {
  const target = (name: string) =>
    route(new URL("https://clickbox.dev/playground/?demo=" + name));
  expect(target("impact")).toEqual({
    demo: "migrations",
    invalid: false,
  });
  expect(target("missing")).toEqual({
    demo: "queries",
    invalid: true,
  });
});
it("ranks a matching title above a body reference", () => {
  const entry = {
    label: "Overview",
    text: "read imports",
    href: "/docs/",
    navTitle: "",
    page: "",
  };
  expect(
    matches([entry, { ...entry, label: "Imports" }], " IMPORTS ")[0]?.label,
  ).toBe("Imports");
});
it.effect(
  "queues commands until startup and discards replies from a failed worker",
  () =>
    Effect.gen(function* () {
      const sent: unknown[] = [];
      const workers: Worker[] = [];
      const client = makeClient(
        () => {
          const worker = Object.assign(new EventTarget(), {
            postMessage: (m: unknown) => {
              sent.push(m);
            },
            terminate() {},
            onerror: null,
            onmessage: null,
            onmessageerror: null,
          }) as Worker;
          workers.push(worker);
          return worker;
        },
        () => {},
      );
      const reply = (i: number, data: unknown) =>
        workers[i]!.onmessage!(new MessageEvent("message", { data }));
      const request = () =>
        Effect.forkChild(client.request({ action: "state" }), {
          startImmediately: true,
        });
      const first = yield* request();
      expect(sent).toEqual([]);
      workers[0]!.onerror!(new Event("error") as ErrorEvent);
      expect((yield* Effect.flip(Fiber.join(first))).message).toBe(
        "Editor unavailable",
      );
      const second = yield* request();
      reply(0, { status: "Ready" });
      expect(sent).toEqual([]);
      reply(1, { status: "Starting" });
      expect(sent).toEqual([{ id: 2, action: "state" }]);
      reply(1, { id: 2, value: "ok" });
      expect(yield* Fiber.join(second)).toBe("ok");
      client.stop();
    }),
);

it("escapes code and types in the typed examples", () => {
  const text = 'Array<"&">';
  const node = { type: "hover", start: 0, length: 5, text };
  expect(typedCode("ts", "Array<img src=x>", { nodes: [node] })).toBe(
    '<span class="type-name" tabindex="0" data-start="0" data-type="Array&lt;&quot;&amp;&quot;&gt;" aria-label="Array, Array&lt;&quot;&amp;&quot;&gt;">Array</span>&lt;img src=x&gt;',
  );
});
