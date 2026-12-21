import { Head, Mount, Route, Router, UiSchema } from "@effect/ui";
import { Html, HtmlHead } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { pageHost } from "./pageHost.ts";

export const Routes = Route.union({
  Home: Route.make("/"),
  Docs: Route.make("/docs"),
  Playground: Route.make("/playground", {
    search: {
      source: Schema.optional(Schema.String),
      demo: Schema.optional(Schema.String),
    },
  }),
  Index: Route.make("/index.html"),
});

const home = {
  path: "/",
  title: "Clickbox · ClickHouse for TypeScript",
  description:
    "The ClickHouse toolbox for TypeScript. Import .sql files with inferred types, check queries offline, and manage schemas, migrations and backfills in native SQL.",
} as const;
const pages = {
  Home: home,
  Index: home,
  Docs: {
    path: "/docs/",
    title: "Clickbox docs",
    description:
      "Guides and reference for Clickbox: typed SQL imports, query checks, migrations and backfills for ClickHouse and TypeScript.",
  },
  Playground: {
    path: "/playground/",
    title: "Playground · Clickbox",
    description:
      "Edit ClickHouse SQL in your browser and watch the TypeScript types change. Try typed queries, schema migrations and resumable backfills.",
  },
} as const;

const current = { route: Routes, hash: Schema.String };
const Message = UiSchema.TaggedEnum({ ChangedRoute: current });

// The existing editors and hydrated widgets own their DOM inside this mount.
const Outlet = Mount.makeStream(
  "PageOutlet",
  { args: current },
  (node: HTMLElement, _, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const router = yield* Router.Router;
        const show = pageHost(node, router);
        return changes.pipe(
          Stream.switchMap(({ route }) =>
            Stream.fromEffectDrain(
              Effect.promise((signal) => show(pages[route._tag].path, signal)),
            ),
          ),
        );
      }),
    ),
);

export const App = Html.component({
  name: "Site",
  props: Schema.Struct({ route: Routes }),
  model: Schema.Struct(current),
  message: Message,
}).make({
  init: ({ props }) => ({ route: props.route, hash: "" }),
  update: (_, { route, hash }) => ({ route, hash }),
  subscriptions: ({ model }) => [
    Router.subscription(Routes, model.route, (route, location) =>
      Message.ChangedRoute({ route, hash: location.hash }),
    ),
  ],
  head: ({ model }) => {
    const { path, title, description } = pages[model.route._tag];
    const url = "https://clickbox.dev" + path;
    return [
      HtmlHead.lang("en"),
      Head.title(title),
      HtmlHead.link({ rel: "canonical", href: url }),
      HtmlHead.meta({ name: "description", content: description }),
      HtmlHead.meta({ property: "og:title", content: title }),
      HtmlHead.meta({ property: "og:description", content: description }),
      HtmlHead.meta({ property: "og:type", content: "website" }),
      HtmlHead.meta({ property: "og:url", content: url }),
      HtmlHead.meta({ name: "twitter:card", content: "summary" }),
    ];
  },
  view: (h, model) => h.div.onMount(Outlet(model)).children(),
});
