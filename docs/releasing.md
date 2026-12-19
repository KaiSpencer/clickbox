# Release Clickbox

## Local artifacts

Use Node 24 and Nub 0.11.4. Start Docker for the ClickHouse tests.

```sh
nub install --frozen-lockfile
nub run check
CLICKBOX_ARTIFACTS="$PWD/dist/packages" nub run test
```

`check` includes `check:packages`, which builds the tools, assembles public manifests, packs both tarballs and runs an isolated smoke test. For just the files, run `nub run pack:packages`. Inspect `dist/packages/inventory.json` for artifact names, sizes and SHA-512 integrity. The workspace manifests stay private. Use only tarballs from the inventory.

To try the standalone CLI before publication, run this from the checkout.

```sh
artifacts="$PWD/dist/packages"
example=$(mktemp -d)
cd "$example"
npm init -y
npm install -D "$artifacts"/clickbox-cli-*.tgz
npx clickbox --version
npm install "$artifacts"/clickbox-[0-9]*.tgz @clickhouse/client@1.26.0
npm install -D tsrs@7.1.0 @types/node@24
npx clickbox init
```

The parser comes from the Git revision in the core manifest. Updating it requires reviewing the upstream distribution, updating the pinned WASM digest, checking third-party notices and running both offline and live checks. Consumers receive the Node glue and WASM alongside the tooling. They do not need the Git checkout.

## Version preparation

Keep both published versions aligned. Run `nub run changeset` for changes to shipped code, including bundled internal packages. Select the affected public package. The fixed group advances together. After the first candidate is accepted, run `nub run changeset version` in a release branch, review all manifests and changelogs, refresh the lockfile with Nub and open a version PR. The initial patch changeset takes 0.1.0-rc.0 to 0.1.0. If another candidate is needed first, increment the rc suffix together on both packages and retain that changeset.

Before freezing the candidate, integrate the bulk-insert work and run its Promise and Effect cases through both packed production fixtures. Check the runtime dependency graph and SQL contracts again. Do not change the candidate after staging.

## Initial owner setup

Confirm npm name and scope ownership, maintainer access, 2FA and licence notices. Staging creates registry state even for new names. Do this only with explicit owner authorization. Download the verified CI artifact for the reviewed main commit. Verify the inventory against the tarballs with `node scripts/smoke.ts` after extracting into an empty `dist/packages`.

For initial bootstrap use an authenticated maintainer session with npm 11.19.1 and run `RELEASE_VERSION=0.1.0-rc.0 RELEASE_PACKAGE=all node scripts/stage.ts` from the matching checkout. Record the SHA, inventory and stage IDs. This submits real candidates to npm.

Configure the GitHub environment `npm-stage` with required owner review and main-only deployment. For each npm package configure GitHub Actions trusted publishing for KaiSpencer/clickbox, workflow `release.yml`, environment `npm-stage`, allowing only `npm stage publish`. Do not provision a publishing token.

## Subsequent releases

Dispatch **Stage npm release** on main with the exact reviewed version. The workflow runs CI, including native platform smoke tests, before the environment gate. It stages those same tarballs using OIDC. Candidates use `next` and stable releases use `latest`. A matching published integrity is skipped. A mismatch stops the run.

For an interrupted batch, use `npm stage list`, `npm stage view` and `npm stage download` with a maintainer session. Compare downloaded hashes with the original inventory. Select each missing package individually on the same reviewed commit. Stop if the rebuilt inventory differs. A staged version is already occupied. Never reject a stage automatically.

Only after separate approval, a maintainer runs `npm stage approve <stage-id>` with 2FA for each artifact. This publishes immediately. Approve clickbox first, then @clickbox/cli. Confirm each registry version, integrity and dist-tag, then repeat the [getting started](getting-started.md) flow in an empty directory using the published tag. For stable versions replace `@next` with the exact stable version. Record the previous working tags and use a coordinated corrective version for defects.
