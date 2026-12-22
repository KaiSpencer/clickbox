# Development server design

`clickbox dev` runs a local ClickHouse for one project. It is not in the public docs, the usage text or a changeset yet. The first release that includes the save loop and seed data announces it.

The code is in [packages/cli/src/dev](../../packages/cli/src/dev).

## What exists

| Command | Effect |
| --- | --- |
| `clickbox dev [-- command]` | Start the server, create the objects in `external/` and `schema/`, then run the command with `CLICKBOX_URL` set |
| `clickbox dev --reset` | Delete all local rows and create the database again |
| `clickbox dev url` | Print the address of the running database |
| `clickbox dev list` | Show every development database on this machine |
| `clickbox dev remove [--yes]` | Delete this project's container and data |

`dev: { version: "26.3" }` in `clickbox.config.ts` selects a release or an exact version. The default is the reference release. Each release has its own data volume.

Still to come: applying saved changes, seed data in `seed/`, and projects that only have migrations.

## Never touch another server

- The command takes no address and never reads `CLICKBOX_URL`. It sets the variable only for the command after `--`.
- A container or volume counts as ours only if its label names this project's real path. A matching name is not enough.
- The server listens on 127.0.0.1 with a random password. Docker holds the port and password, so no file in the project does.
- Before the first write through the address, the server must hold a marker with the volume's ID and the project path. Only a server without any databases or history gets a marker, and it is written with `docker exec`, which cannot reach another server.
- The container must publish one port, on 127.0.0.1. Otherwise `clickbox dev` refuses to use it.
- `dev url` makes the same checks and prints nothing until the objects exist.
- `dev remove` lists the exact names first and deletes only what carries this project's label. It checks each volume again just before deleting it, because another one can take the name while the question is open.

## Know what was applied

`clickbox_dev.applied` records `creating` before the first statement and `applied` after the last. An interrupted creation starts again by itself only if the database holds no rows. In every other case that would need the database to be recreated, the command stops and offers `--reset`: the definitions changed, the history is missing, or the database is.

If the connection fails during a statement, nobody knows whether ClickHouse ran it. The command says so and stops.

`schema push` is not used. It refuses to change an object that no migration created, so it works only once on an empty history.

## Clean up

- An exclusive lock on `.clickbox/dev.lock` allows one process per project. The system releases it when the process dies.
- In a terminal the command shares our process group, because it may read keys. The terminal sends Ctrl+C to both. Otherwise the command gets its own group and signals go to the whole group.
- When the command ends, whatever it started is stopped too. In a shared group, `ps` tells those processes apart from a surrounding script or pipeline. A process that moved to its own group in a terminal, such as a background job of an interactive shell, is not found.
- A guard process waits for the end of a pipe from the main process. If that ends without a goodbye, for example after SIGKILL, the guard stops the command and the container. It takes the lock first, so it never stops a container that a new `clickbox dev` uses. A `docker start` that is still under way keeps the pipe open, so the guard acts only after it.

## One server is not a cluster

Replicated engines need Keeper, so the server uses the plain engine instead, as offline replay does. Views run without `DEFINER` and `SQL SECURITY`, because the named users do not exist locally. Both are reported at startup. A view with `REFRESH` runs on its schedule.
