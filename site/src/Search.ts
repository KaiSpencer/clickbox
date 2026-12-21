import { mount } from "./mount.ts";
import { UiSchema } from "@effect/ui";
import { Html, BrowserHost } from "@effect/ui/html";
import { Schema, Effect } from "effect";

type Entry = {
  label: string;
  page: string;
  hash: string;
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

function headings() {
  return Array.from(
    document.querySelectorAll<HTMLElement>("article :is(h1,h2,h3)"),
    (h) => {
      const page = h.closest("article")!;
      const top = h.matches("h1");
      const navTitle = top
        ? document
            .querySelector(`nav a[href="#${page.id}"]`)
            ?.textContent.trim()
        : "";
      let text = h.textContent;
      for (
        let n = h.nextElementSibling;
        n && !n.matches("h1,h2,h3");
        n = n.nextElementSibling
      )
        text += " " + n.textContent;
      return {
        label: h.textContent,
        page: top ? "" : page.querySelector("h1")!.textContent,
        hash: top ? page.id : h.id,
        text: text.toLowerCase(),
        navTitle: navTitle?.toLowerCase() ?? "",
      };
    },
  );
}

export async function startSearch(container: HTMLElement) {
  const index = headings();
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
              ? entries.map(({ hash, label, page }) =>
                  h.a
                    .attr("href", "#" + hash)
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
