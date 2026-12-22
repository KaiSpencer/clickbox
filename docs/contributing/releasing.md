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

Run `nub run changeset` for shipped changes, including bundled internal code. Select the affected public package and commit the generated note. The fixed group advances both versions together.

On main, **Version packages** checks for pending notes and updates one **Version Packages** PR on `changeset-release/main`. Review the generated diff before merging. If an update fails, dispatch **Version packages** on main to retry.

For a local rehearsal in a disposable checkout, run `nub run version:packages` followed by `nub run check:packages`. The first command consumes the notes and runs the local formatter explicitly. Changesets auto-formatting is disabled because it otherwise selects pnpm from the lockfile.

## Which checks run

CI skips all jobs for the repository’s `changeset-release/main` branch. The staging workflow verifies those packages after merge. For other PRs, CI compares the merge result with its base.

- A PR that only adds or edits Changesets notes runs a trial version bump and tests both tarballs on Linux arm64.
- A manually prepared version PR must remove notes, update both changelogs and change only the two version fields to the same higher stable version. It builds and smoke tests both packages on Linux arm64.
- Other diffs run the full checks, tests, ClickHouse E2E and a single package smoke test on Ubuntu arm64 in parallel. Keep unrelated edits out of the version PR. Mixed changes never trigger automatic staging.

## Staging and approval

Merging a version-only bump into main starts **Stage npm release**. A read-only job rebuilds the packages from the merged commit, checks matching versions, smoke tests them, [upgrades a project](testing.md#saved-state) from the latest npm release to them and uploads the inventory and tarballs. Two more jobs then run the E2E suite on the minimum ClickHouse release, which PR CI does not cover. Once all of them pass, the staging job automatically downloads the artifacts, checks their integrity and stages them on npm. Stable versions use `latest` and release candidates use `next`. Matching already-published packages are skipped. An integrity mismatch stops the run.

The repository defaults to read-only workflow permissions. GitHub’s setting allowing Actions to create and approve PRs must be enabled for the built-in token. Only the version job requests contents and PR write access. It creates or updates a PR and never approves or merges it. Only the staging job requests OIDC. Both npm packages trust `KaiSpencer/clickbox`, workflow `release.yml`, environment `npm-stage`, for staging only. Keep the environment restricted to `main` without required reviewers. No npm token is needed.

For manual recovery dispatch **Stage npm release** from main with the exact version in both manifests. Select one package to resume a partial batch. For a transient failure, rerun only failed jobs on the original run to reuse the tested artifacts.

For an interrupted batch, use `npm stage list`, `npm stage view` and `npm stage download` with a maintainer session. Compare downloaded hashes with the original inventory. Select each missing package individually on the same reviewed commit. Stop if the rebuilt inventory differs. A staged version is already occupied. Never reject a stage automatically.

Only after separate approval, a maintainer runs `npm stage approve <stage-id>` with 2FA for each artifact. This publishes immediately. Approve clickbox first, then clickbox-cli. Confirm each registry version, integrity and dist-tag, then repeat the [getting started](../getting-started.md) flow in an empty directory using the published tag. For candidates specify the exact candidate version. Record the previous working tags and use a coordinated corrective version for defects.

### Interactive approval

After reviewing the artifacts, run `nub run stages` with an npm CLI supporting `npm stage` and an unlocked 1Password CLI. If the npm login is missing or expired, the command runs `npm login` and then continues. When its input or output is not a terminal it reports the problem instead. The private `@clickbox/dev` workspace uses the npmjs.org registry. Set `CLICKBOX_NPM_ITEM` to the 1Password item ID if the default title `npmjs.com` is ambiguous. Never put a password, token or OTP in that variable.

Use ↑/↓ to move, Space to toggle Yes/No and Enter to review. Check versions and tags carefully, especially older stages tagged `latest`. Select All includes every listed version. Review the publication order before confirming. Each package publishes in ascending semantic version order, so the highest selected version for each tag goes last. If a batch stops midway, earlier versions may already be live. Confirm with y to publish immediately. No leaves a stage pending. Piping the output only lists stages.

The command requests an OTP from 1Password before each approval, publishes the library before the CLI and stops on failure. Earlier approvals remain published. Check the registry before retrying.

## VS Code extension

The extension in `editors/vscode` is published by hand and has its own version. It starts whichever `clickbox-cli` the project has installed, so it does not need a release for each CLI version.

Do not add a changeset that names `clickbox-sql`. Bumping its version in the **Version Packages** PR would stop that PR counting as version-only, and npm staging would not start.

### Build the extension

Raise `version` in `editors/vscode/package.json` and add an entry to its `CHANGELOG.md`. Neither store accepts the same version twice. Merge that to main, then use Node 24 to build from a clean checkout of the exact commit you are publishing.

The README and changelog become the store page, so they must describe that build. Check that every setting and feature they mention is in the commit, and that anything added since the last release is mentioned. Do not publish an older `.vsix`.

```sh
nub install --frozen-lockfile
cd editors/vscode
npm exec --yes --package=@vscode/vsce@4.1.1 -- vsce package --no-dependencies
```

Install the `.vsix` with **Extensions: Install from VSIX…**. Open a Clickbox project and check hover and completion in a `.sql` file. The [smoke test](testing.md#optional-sql-editor-tooling) checks the same features in a separate VS Code profile. Upload this same file to each store you publish to.

### VS Code Marketplace

Sign in to the [publisher page](https://marketplace.visualstudio.com/manage) and upload the `.vsix` to the `clickbox` publisher. For the first release, create that publisher and add a new Visual Studio Code extension. For later ones, choose **Update** on the existing extension. No access token is needed.

### Open VSX

The extension is not on Open VSX yet. Cursor and other editors install from there. The first release needs an [Eclipse account](https://accounts.eclipse.org/user/register) with your GitHub username filled in and a signed publisher agreement, which you accept from the [Open VSX profile page](https://open-vsx.org/user-settings/profile). Create an [access token](https://open-vsx.org/user-settings/tokens), then publish from `editors/vscode` in zsh. Skip `create-namespace` after the first release.

```sh
read -s "OVSX_PAT?Open VSX token: " && export OVSX_PAT
npx ovsx@1.5.0 create-namespace clickbox
npx ovsx@1.5.0 publish "clickbox-sql-$(node -p 'require("./package.json").version').vsix"
unset OVSX_PAT
```

Delete the token afterwards. The listing shows as unverified until you [claim the namespace](https://github.com/EclipseFdn/open-vsx.org/issues/new/choose). Do that after the Marketplace release, because the form asks about a matching publisher there.
