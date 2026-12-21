import { mount } from "./mount.ts";
import { UiSchema } from "@effect/ui";
import { Html, BrowserHost } from "@effect/ui/html";
import { Schema, Effect } from "effect";

type Entry = {
  label: string;
  page: string;
  href: string;
  text: string;
  navTitle: string;
};
export function matches(index: Entry[], input: string) {
  const query = input.trim().toLowerCase();
  const score = ({ label, navTitle, text }: Entry) =>
    navTitle === query
      ? 4
      : label.toLowerCase() === query
        ? 3
        : label.toLowerCase().includes(query) || navTitle.includes(query)
          ? 2
          : text.includes(query)
            ? 1
            : 0;
  return query
    ? index.filter(score).sort((a, b) => score(b) - score(a))
    : index;
}

export async function startSearch(container: HTMLElement) {
  const response = await fetch("/docs-search.json");
  if (!response.ok) throw Error("Search unavailable");
  const index: Entry[] = await response.json();
  const Message = UiSchema.TaggedEnum({
    ChangedQuery: { query: Schema.String },
  });
  const Search = Html.component({
    name: "Search",
    model: Schema.Struct({ query: Schema.String }),
    message: Message,
  }).make({
    init: () => ({ query: "" }),
    update: ($, { query }) => $.evolve({ query }),
    view: (h, { query }) => {
      const entries = matches(index, query);
      return h.div(
        h.input
          .attr("type", "search")
          .attr("aria-label", "Search docs")
          .attr("placeholder", "Search docs…")
          .value(query)
          .on("input", ({ value }) => Message.ChangedQuery({ query: value })),
        h.div
          .attr("id", "hits")
          .children(
            ...(entries.length
              ? entries.map(({ href, label, page }) =>
                  h.a
                    .attr("href", href)
                    .children(label, page ? h.small(page) : ""),
                )
              : ["No matches. Try “offline” or “imports”."]),
          ),
      );
    },
  });

  await mount(
    Effect.gen(function* () {
      const root = yield* BrowserHost.mountEffect(Search, {}, container);
      yield* root.adopted;
    }),
  );
}
