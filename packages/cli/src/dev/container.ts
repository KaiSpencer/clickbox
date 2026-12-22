import {
  docker,
  dockerHolding,
  image as reference,
} from "@clickbox/core/docker";
import { fault } from "@clickbox/migrations/changes";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import type { Writable } from "node:stream";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { Target } from "./child.ts";
import range from "../../../../compatibility.json" with { type: "json" };

export const labels = {
  project: "clickbox.dev.project",
  release: "clickbox.dev.release",
  id: "clickbox.dev.id",
};

/** One container per directory that holds the schema. */
export const containerName = (root: string) =>
  "clickbox-dev-" +
  createHash("sha256").update(root).digest("hex").slice(0, 12);
const volumeName = (root: string, release: string) =>
  containerName(root) + "-" + release;

export function serverImage(version: string = range.reference) {
  const release = version.split(".").slice(0, 2).join(".");
  const pin = Object.entries(range.pins).find(
    ([series, pin]) => version === series || version === pin.version,
  )?.[1];
  const [repository] = reference.split(":");
  return {
    release,
    image: repository + ":" + version + (pin ? "@" + pin.digest : ""),
  };
}

const missing = (error: Error) =>
  /no such (container|volume)/i.test(error.message);

const Labels = Schema.NullOr(Schema.Record(Schema.String, Schema.String));
const Ports = Schema.NullOr(
  Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ HostIp: Schema.String, HostPort: Schema.String }),
      ),
    ),
  ),
);
const Container = Schema.Struct({
  Id: Schema.String,
  Name: Schema.String,
  State: Schema.Struct({ Running: Schema.Boolean }),
  Config: Schema.Struct({
    Labels,
    Env: Schema.NullOr(Schema.Array(Schema.String)),
  }),
  Mounts: Schema.Array(
    Schema.Struct({
      Name: Schema.optional(Schema.String),
      Destination: Schema.String,
    }),
  ),
  HostConfig: Schema.Struct({
    NetworkMode: Schema.String,
    PublishAllPorts: Schema.Boolean,
    PortBindings: Ports,
  }),
  // What is really open. It lists closed ports as null, and nothing while the
  // container is stopped.
  NetworkSettings: Schema.Struct({ Ports }),
});
const Volume = Schema.Struct({
  Name: Schema.String,
  CreatedAt: Schema.String,
  Labels,
});
type Container = typeof Container.Type;
type Volume = typeof Volume.Type;

const decode = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(schema)));
const inspect = <A>(
  kind: "container" | "volume",
  schema: Schema.Codec<A, any>,
  names: readonly string[],
) =>
  // One by one, because Docker fails the whole command if one of them has just
  // disappeared.
  Effect.forEach(
    names,
    (name) =>
      docker(kind, "inspect", name).pipe(
        Effect.flatMap(decode(schema)),
        Effect.catchIf(
          (error): error is Error => error instanceof Error && missing(error),
          () => Effect.succeed([] as readonly A[]),
        ),
      ),
    { concurrency: 4 },
  ).pipe(Effect.map((found) => found.flat()));

const dataDirectory = "/var/lib/clickhouse";
const mounted = (container: Container) =>
  container.Mounts.find((m) => m.Destination === dataDirectory)?.Name;

// A name proves nothing. Only the label says that `clickbox dev` made this for
// this project.
const owned = Effect.fn("Dev.owned")(function* <A extends Container | Volume>(
  kind: "container" | "volume",
  root: string,
  found: A,
) {
  const label = "Labels" in found ? found.Labels : found.Config.Labels;
  if (label?.[labels.project] !== root)
    return yield* fault(
      "Docker " + kind + " " + found.Name.replace(/^\//, ""),
      "clickbox dev did not create this for " +
        root +
        ". Nothing was changed. Rename or remove it yourself.",
    );
  return found;
});

const findContainer = Effect.fn("Dev.findContainer")(function* (root: string) {
  const [found] = yield* inspect("container", Container, [containerName(root)]);
  return found ? yield* owned("container", root, found) : undefined;
});

// Somebody can create the container again with our labels but other ports.
const loopbackOnly = Effect.fn("Dev.loopbackOnly")(function* (
  container: Container,
) {
  const { NetworkMode, PublishAllPorts, PortBindings } = container.HostConfig;
  const local = (ports: typeof PortBindings) =>
    Object.entries(ports ?? {}).every(
      ([name, bindings]) =>
        !bindings?.length ||
        (name === "8123/tcp" &&
          bindings.every(({ HostIp }) => HostIp === "127.0.0.1")),
    );
  if (
    NetworkMode === "host" ||
    NetworkMode.startsWith("container:") ||
    PublishAllPorts ||
    PortBindings?.["8123/tcp"]?.length !== 1 ||
    !local(PortBindings) ||
    !local(container.NetworkSettings.Ports)
  )
    return yield* fault(
      "Docker container " + container.Name.slice(1),
      "It does not listen only on 127.0.0.1. Nothing was changed. Remove the container with docker rm -f " +
        container.Name.slice(1) +
        ". The next clickbox dev creates it again with the same data.",
    );
});

/**
 * Our lock covers one user of one machine, but others can share this Docker. A
 * running container may be theirs, so never take it over.
 */
const idle = Effect.fn("Dev.idle")(function* (container: Container) {
  const name = container.Name.slice(1);
  if (container.State.Running)
    return yield* fault(
      "Docker container " + name,
      "It is already running, perhaps for another session. Nothing was changed. If nothing uses it, stop it with docker stop " +
        name +
        ".",
    );
});

const freePort = Effect.callback<string, Error>((resume) => {
  const server = createServer()
    .on("error", (error) => resume(Effect.fail(error)))
    .listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resume(Effect.succeed(String(port))));
    });
});

/** Connection details, read from Docker so that no file has to hold them. */
function connection(container: Container) {
  const port =
    container.HostConfig.PortBindings?.["8123/tcp"]?.[0]?.HostPort ?? "";
  const password =
    container.Config.Env?.find((entry) =>
      entry.startsWith("CLICKHOUSE_PASSWORD="),
    )?.slice("CLICKHOUSE_PASSWORD=".length) ?? "";
  const url = new URL("http://127.0.0.1:" + port);
  url.username = "default";
  url.password = password;
  return { port, password, url };
}

const identity = ({ Name, CreatedAt, Labels }: Volume) => ({
  name: Name,
  id: Labels?.[labels.id],
  created: CreatedAt,
});

/**
 * Docker mounts a volume by name, and another one can have taken the name since
 * we looked. Once a container uses a volume, nobody can replace it.
 */
const mountedVolume = Effect.fn("Dev.mountedVolume")(function* (
  root: string,
  id: string,
  expected: Volume,
) {
  const [container] = yield* inspect("container", Container, [id]);
  const name = container && mounted(container);
  const [found] = yield* inspect("volume", Volume, name ? [name] : []);
  if (
    !found ||
    JSON.stringify(identity(found)) !== JSON.stringify(identity(expected)) ||
    found.Labels?.[labels.project] !== root
  )
    return yield* fault(
      "Docker volume " + expected.Name,
      "Somebody replaced it during startup. ClickHouse was not started. Run clickbox dev again.",
    );
});

const described = (root: string, container: Container, data: Volume) => ({
  id: container.Id,
  ...connection(container),
  /** What the server must say about itself before anything writes to it. */
  marker: { id: data.Labels?.[labels.id] ?? "", project: root },
});
export type Server = ReturnType<typeof described>;

const create = Effect.fn("Dev.create")(function* (
  root: string,
  image: string,
  volume: string,
  port: string,
  password: string,
) {
  return yield* docker(
    "create",
    "--name",
    containerName(root),
    "--label",
    labels.project + "=" + root,
    "-v",
    volume + ":" + dataDirectory,
    // Reachable from this machine only.
    "-p",
    "127.0.0.1:" + port + ":8123",
    "-e",
    "CLICKHOUSE_PASSWORD=" + password,
    image,
  );
});

/**
 * Download the image first, with visible progress and a working Ctrl+C. It can
 * take minutes, so `owns` tells the guard which process to stop.
 */
export const pull = Effect.fn("Dev.pull")(function* (
  image: string,
  owns: (owned: { child: Target | null }) => void,
) {
  const present = yield* docker("image", "inspect", image).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => /no such image/i.test(error.message),
      () => Effect.succeed(false),
    ),
  );
  if (present) return;
  yield* Effect.callback<void, Error>((resume) => {
    const child = spawn("docker", ["pull", image], {
      detached: true,
      stdio: ["ignore", process.stderr, "inherit"],
    });
    if (child.pid !== undefined) owns({ child: { pid: child.pid } });
    child.on("error", (error) => resume(Effect.fail(error)));
    child.on("exit", (code) => {
      owns({ child: null });
      resume(
        code === 0
          ? Effect.void
          : Effect.fail(Error("Could not download " + image)),
      );
    });
    return Effect.sync(() => child.kill());
  });
});

const portTaken = (error: Error) =>
  /port is already allocated|address already in use|ports are not available/i.test(
    error.message,
  );

/** Whoever stops the container if this process is killed. */
export type Guard = {
  readonly claim: (container: string) => void;
  /** Open while a start may still happen. */
  readonly pipe: Writable;
};

/** Start a server on this project's data. */
export const startServer = Effect.fn("Dev.startServer")(function* (
  root: string,
  { release, image }: { release: string; image: string },
  { claim, pipe }: Guard,
) {
  // Look at both names before creating anything.
  const existing = yield* findContainer(root);
  if (existing) {
    yield* loopbackOnly(existing);
    yield* idle(existing);
  }
  const volume = volumeName(root, release);
  let [data] = yield* inspect("volume", Volume, [volume]);
  if (!data) {
    yield* docker(
      "volume",
      "create",
      "--label",
      labels.project + "=" + root,
      "--label",
      labels.release + "=" + release,
      "--label",
      labels.id + "=" + randomUUID(),
      volume,
    );
    [data] = yield* inspect("volume", Volume, [volume]);
  }
  if (!data) return yield* Effect.fail(Error("Docker did not keep " + volume));
  yield* owned("volume", root, data);
  // Without an ID no marker can prove later that this data is ours.
  if (!data.Labels?.[labels.id])
    return yield* fault(
      "Docker volume " + volume,
      "It has no " +
        labels.id +
        " label, so clickbox dev did not create it. Nothing was changed. Rename or remove it yourself.",
    );

  // Every session has its own container. Docker gives a name to only one of
  // them, so of two that start together one fails here, before anything runs.
  // The volume keeps the data, and the address and password stay the same.
  const previous = existing && connection(existing);
  const password = previous?.password || randomUUID();
  if (existing)
    yield* docker("rm", existing.Id).pipe(
      Effect.catchIf(missing, () => Effect.void),
    );
  const prepare = Effect.fn("Dev.prepare")(function* (port: string) {
    const id = yield* create(root, image, volume, port, password).pipe(
      Effect.mapError((error) =>
        /is already in use by container/i.test(error.message)
          ? Error(
              "Another session has just started clickbox dev for " + root + ".",
            )
          : error,
      ),
    );
    // A container with the wrong volume must not stay.
    yield* mountedVolume(root, id, data).pipe(
      Effect.tapError(() => docker("rm", id).pipe(Effect.ignore)),
    );
    claim(id);
    return id;
  });
  let id = yield* prepare(previous?.port || (yield* freePort));
  const moved = yield* dockerHolding(pipe, "start", id).pipe(
    Effect.as(false),
    Effect.catchIf(portTaken, () => Effect.succeed(true)),
  );
  if (moved) {
    yield* docker("rm", id);
    id = yield* prepare(yield* freePort);
    yield* dockerHolding(pipe, "start", id);
  }
  const [container] = yield* inspect("container", Container, [id]);
  if (!container) return yield* Effect.fail(Error("Docker did not keep " + id));
  yield* loopbackOnly(container);
  return { ...described(root, container, data), moved };
});

export const stopServer = (id: string) =>
  docker("stop", id).pipe(
    Effect.catchIf(missing, () => Effect.void),
    // Stopping twice does no harm.
    Effect.retry({ times: 2, schedule: Schedule.spaced("1 second") }),
    Effect.asVoid,
  );

const waited = (id: string) =>
  Effect.callback<void>((resume) => {
    // Outside our process group, so that Ctrl+C in a terminal does not end it.
    const child = spawn("docker", ["wait", id], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => resume(Effect.void));
    child.on("exit", () => resume(Effect.void));
    return Effect.sync(() => child.kill());
  });
/** Succeeds when the container stops for any reason. */
export const stopped = Effect.fn("Dev.stopped")(function* (id: string) {
  for (;;) {
    yield* waited(id);
    // The end of our client says nothing about the container.
    const [container] = yield* inspect("container", Container, [id]);
    if (!container?.State.Running) return;
    yield* Effect.sleep("1 second");
  }
});

// Runs inside our own container, so unlike a request to an address it cannot
// reach any other server.
export const runInside = (id: string, sql: string) =>
  docker(
    "exec",
    id,
    "sh",
    "-c",
    'clickhouse-client --password "$CLICKHOUSE_PASSWORD" --multiquery --query "$1"',
    "sh",
    sql,
  );

export const running = Effect.fn("Dev.running")(function* (root: string) {
  const found = yield* findContainer(root);
  if (!found?.State.Running) return undefined;
  yield* loopbackOnly(found);
  const [data] = yield* inspect(
    "volume",
    Volume,
    [mounted(found)].filter((name) => name !== undefined),
  );
  return data && described(root, found, yield* owned("volume", root, data));
});

const split = (output: string) => output.split("\n").filter(Boolean);
const everything = Effect.gen(function* () {
  const filter = ["--filter", "label=" + labels.project];
  const containers = yield* docker("ps", "-aq", ...filter).pipe(
    Effect.flatMap((ids) => inspect("container", Container, split(ids))),
  );
  const volumes = yield* docker("volume", "ls", "-q", ...filter).pipe(
    Effect.flatMap((names) => inspect("volume", Volume, split(names))),
  );
  return { containers, volumes };
});

/** Every development database on this machine, by project. */
export const list = Effect.gen(function* () {
  const { containers, volumes } = yield* everything;
  return volumes
    .map((volume) => {
      const container = containers.find((c) => mounted(c) === volume.Name);
      return {
        project: volume.Labels?.[labels.project] ?? "",
        release: volume.Labels?.[labels.release] ?? "",
        volume: volume.Name,
        container: container?.Name.slice(1),
        port: container?.State.Running ? connection(container).port : undefined,
      };
    })
    .sort(
      (a, b) =>
        a.project.localeCompare(b.project) ||
        a.release.localeCompare(b.release),
    );
});

/** What `dev remove` deletes. The labels must name exactly this project. */
export const belongings = Effect.fn("Dev.belongings")(function* (root: string) {
  const { containers, volumes } = yield* everything;
  const own = containers.filter(
    (c) => c.Config.Labels?.[labels.project] === root,
  );
  for (const container of own) yield* idle(container);
  return {
    containers: own.map((c) => ({ id: c.Id, name: c.Name.slice(1) })),
    volumes: volumes
      .filter((v) => v.Labels?.[labels.project] === root)
      .map(identity),
  };
});

/** Delete exactly these. `done` hears about each one. */
export const remove = Effect.fn("Dev.remove")(function* (
  root: string,
  { containers, volumes }: Effect.Success<ReturnType<typeof belongings>>,
  done: (what: string) => void,
) {
  // Docker deletes a volume by name only, and another one can have taken the
  // name while the question was open.
  const current = Effect.fn("Dev.current")(function* (
    volume: (typeof volumes)[number],
  ) {
    const [found] = yield* inspect("volume", Volume, [volume.name]);
    if (!found) return false;
    const now = identity(yield* owned("volume", root, found));
    if (now.id !== volume.id || now.created !== volume.created)
      return yield* fault(
        "Docker volume " + volume.name,
        "Somebody replaced it since it was listed. It was not deleted.",
      );
    return true;
  });
  for (const volume of volumes) yield* current(volume);
  for (const { id, name } of containers) {
    // Without force, so that it fails if somebody has started it meanwhile.
    yield* docker("rm", id);
    done("container " + name);
  }
  for (const volume of volumes)
    if (yield* current(volume)) {
      yield* docker("volume", "rm", volume.name);
      done("volume " + volume.name);
    }
});
