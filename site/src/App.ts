import {
  Command,
  Component,
  Head,
  Mount,
  Route,
  Router,
  UiSchema,
} from "@effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { Screens } from "./Pages.ts";
import { guideIds, guides } from "./guides.ts";

export const Routes = Route.union({
  Home: Route.make("/"),
  Docs: Route.make("/docs"),
  Guide: Route.make("/docs/:id", {
    params: { id: Schema.Literals(guideIds) },
  }),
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
const Screen = Schema.Literals(["Home", "Docs", "Playground"]);
const screenOf = (route: typeof Routes.Type) =>
  route._tag === "Index"
    ? "Home"
    : route._tag === "Guide"
      ? "Docs"
      : route._tag;

function pageOf(route: typeof Routes.Type) {
  if (route._tag !== "Guide") return pages[route._tag];
  const guide = guides.find(({ id }) => id === route.params.id)!;
  return {
    path: "/docs/" + guide.id,
    title: guide.title + " · Clickbox docs",
    description: guide.description,
  };
}
const Action = Schema.Literals([
  "search",
  "run",
  "visibilitychange",
  "dismiss-hints",
]);
const Message = UiSchema.TaggedEnum({
  ChangedRoute: current,
  Ready: { screen: Screen },
  Shortcut: { button: Action },
});
const Load = Mount.makeStream(
  "LoadPage",
  { args: { screen: Screen } },
  (_: HTMLElement, __, changes) =>
    changes.pipe(
      Stream.switchMap(({ screen }) =>
        Stream.fromEffect(
          Effect.promise(() => Screens[screen].preload()).pipe(
            Effect.as(Message.Ready({ screen })),
          ),
        ),
      ),
    ),
);
const Activate = Command.make(
  "Shortcut",
  { args: { button: Action } },
  ({ button }) =>
    Effect.sync(() => {
      if (button === "dismiss-hints" || button === "visibilitychange")
        document
          .querySelector("#home,#sandbox")
          ?.dispatchEvent(new Event(button));
      else document.getElementById(button)?.click();
      return Component.noop;
    }),
);
export const App = Html.component({
  name: "Site",
  props: Schema.Struct({ route: Routes }),
  model: Schema.Struct({ ...current, visible: Schema.NullOr(Screen) }),
  message: Message,
}).make({
  init: ({ props }) => ({ route: props.route, hash: "", visible: null }),
  update: ($, message) =>
    Message.match(message, {
      ChangedRoute: ({ route, hash }) => $.evolve({ route, hash }),
      Ready: ({ screen }) =>
        $.evolve({
          visible:
            screenOf($.model.route) === screen ? screen : $.model.visible,
        }),
      Shortcut: ({ button }) => $.run(Activate.make({ button })),
    }),
  subscriptions: ({ model }) => {
    const route = Router.subscription(Routes, model.route, (route, location) =>
      Message.ChangedRoute({ route, hash: location.hash }),
    );
    const shortcut = (button: typeof Action.Type) =>
      Message.Shortcut({ button });
    if (model.visible === "Docs")
      return [
        route,
        HtmlSubscription.shortcuts([
          { key: "k", mod: true, message: shortcut("search") },
        ]),
      ];
    const dismiss = {
      key: "Escape",
      whileTyping: true,
      preventDefault: false,
      message: shortcut("dismiss-hints"),
    };
    if (model.visible === "Home")
      return [
        route,
        HtmlSubscription.shortcuts([dismiss]),
        HtmlSubscription.onVisibility(() => shortcut("visibilitychange")),
      ];
    const queries =
      model.visible === "Playground" &&
      model.route._tag === "Playground" &&
      (!model.route.search.demo || model.route.search.demo === "queries");
    return [
      route,
      HtmlSubscription.shortcuts(
        queries
          ? [
              dismiss,
              {
                key: "Enter",
                mod: true,
                whileTyping: true,
                message: shortcut("run"),
              },
            ]
          : [dismiss],
      ),
    ];
  },
  head: ({ model }) => {
    const { path, title, description } = pageOf(model.route);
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
  view: (h, model) => {
    const screen = screenOf(model.route);
    const props = { hash: model.hash, search: Routes.print(model.route) };
    const fallback = () =>
      h.a.attr("href", pageOf(model.route).path).children("Reload page");
    return h.div
      .onMount(Load({ screen }))
      .children(
        h.keepAlive((s) =>
          model.visible === "Home"
            ? Screens.Home(s, { key: "home", props, fallback })
            : model.visible === "Playground"
              ? Screens.Playground(s, { key: "playground", props, fallback })
              : model.visible === "Docs"
                ? Screens.Docs(s, { key: "docs", props, fallback })
                : h.span(),
        ),
      );
  },
});
