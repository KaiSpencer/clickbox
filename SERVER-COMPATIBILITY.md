# Maintaining ClickHouse compatibility

Edit [compatibility.json](compatibility.json) and run `node scripts/compatibility.mjs sync`. The normal checks verify the generated documentation and Compose defaults, the chDB dependency and the reference pins. The installed CLI embeds the range from its own release.

Keep the previous LTS as the minimum and the current LTS as the reference. Review the floor when a new LTS ships. Announce any removal as a breaking change. Use the same pin for roles that coincide. The upper end is the newest stable series verified by the suite. A request for an older series can be checked without changing the range by running **Server compatibility** in Actions with a release series or exact build.

Full PR CI exercises the pinned reference and upgrades to it from the minimum. The nightly run covers every release in the range, also with the tests on two servers, and the release workflow runs the suite on the pinned minimum before staging. Changes to the declaration also exercise every intervening release and upgrade from the reference to the maximum. The compatibility pair and npm packaging tests run separately on the reference. Run the expanded matrix before publishing a new range. A chDB update must include the actual embedded ClickHouse version and pass integration, offline contracts and the server matrix.

Nightly runs resolve each monthly tag to a digest, deduplicate the stable and development canaries, and save the build and seed in the server artifacts. Failed runs update tracking issues. Two successful runs close an issue. Automation proposes verified patch pins and the next stable series in a draft PR. A failure on head alone does not prevent the proposal. Review the draft and run the matrix before merging. If the range falls behind by more than one release, verify the missing releases together in a manifest PR.

## Reproduce a failure

Run `nub run build:tools` and use the image and seed from the artifact. Use a disposable Compose project and a free port. For example, after setting `CLICKBOX_E2E_IMAGE` and `CLICKBOX_PROPERTY_SEED` in the environment, run

```sh
export COMPOSE_PROJECT_NAME=clickbox-repro CLICKBOX_E2E_PORT=18223
CLICKBOX_PROPERTY_RUNS=256 nub run test:server
docker compose -f e2e/compose.yaml down -v
```

For upgrades use `nub run test:upgrade` with optional `CLICKBOX_UPGRADE_FROM` and `CLICKBOX_UPGRADE_TO` series from the pins. The test restarts its own service and removes the data volume. Set `CLICKBOX_E2E_UPGRADE_PORT` to override port 18124.

## Behaviour changes

Keep independent reference columns in [columns.json](e2e/native/columns.json). Record type transitions in [transitions.ts](e2e/native/transitions.ts) with the setting, boundary and exact types. Check both sides and the embedded engine. Remove transitions once all three of the minimum, reference and embedded engines use the new behaviour. Investigate schema drift and backfill identity failures separately. Never waive these checks to advance the range.
