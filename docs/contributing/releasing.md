# Release Clickbox

## Local artifacts

Use Node 24 and Nub 0.11.4. Start Docker for the ClickHouse tests.

```sh
nub install --frozen-lockfile
nub run check
CLICKBOX_ARTIFACTS="$PWD/dist/packages" nub run test:packaging
```

`check` includes `check:packages`, which builds the tools, assembles public manifests, packs both tarballs and runs an isolated smoke test. `test:packaging` installs the same tarballs into separate projects. CI and the release workflow run the other tests. For just the files, run `nub run pack:packages`. Inspect `dist/packages/inventory.json` for artifact names, sizes and SHA-512 integrity. The workspace manifests stay private. Use only tarballs from the inventory.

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

Run `nub run changeset` for shipped changes, including bundled internal code. Select the affected public package and commit the generated note. The fixed group advances both npm versions together. The [VS Code extension](#vs-code-extension) has its own version.

On main, **Version packages** checks for pending notes and updates one **Version Packages** PR on `changeset-release/main`. Review the generated diff before merging. If an update fails, dispatch **Version packages** on main to retry.

For a local rehearsal in a disposable checkout, run `nub run version:packages` followed by `nub run check:packages`. The first command consumes the notes and runs the local formatter explicitly. Changesets auto-formatting is disabled because it otherwise selects pnpm from the lockfile.

## Which checks run

On the repository’s `changeset-release/main` branch, CI skips every job except the final `CI` check, which then passes. The staging workflow verifies the packages and the extension after merge. GitHub holds back workflows on this PR because a bot opened it, so **Version packages** sets the required `CI` check itself. It does so only if the PR changes nothing but versions, changelogs and notes. If the check is missing, for example for a release candidate, review the diff and choose **Approve workflows to run** on the PR. For other PRs, CI compares the merge result with its base.

- A PR that only adds or edits Changesets notes runs a trial version bump, tests both tarballs and builds the extension on Linux arm64.
- A manually prepared version PR must remove notes and raise only versions, with their changelogs. The two npm packages change together to the same higher stable version. The extension can change with them or alone. CI builds and smoke tests both packages and builds the extension on Linux arm64.
- Other diffs run the full checks, tests, ClickHouse E2E and a single package smoke test on Ubuntu arm64 in parallel. Keep unrelated edits out of the version PR. Mixed changes never trigger automatic staging.

A full PR that touches the extension, the language server or the release scripts also packages the extension and tests it in VS Code.

## Staging and approval

Merging a version-only bump into main starts **Stage npm release**. If only the extension's version changed, no npm package is built or staged. A read-only job rebuilds the packages from the merged commit, checks matching versions, smoke tests them, [upgrades a project](testing.md#saved-state) from the latest npm release to them and uploads the inventory and tarballs. Two more jobs then run the E2E suite on the minimum ClickHouse release, which PR CI does not cover. Once all of them pass, the staging job automatically downloads the artifacts, checks their integrity and stages them on npm. Stable versions use `latest` and release candidates use `next`. Matching already-published packages are skipped. An integrity mismatch stops the run.

The repository defaults to read-only workflow permissions. GitHub’s setting allowing Actions to create and approve PRs must be enabled for the built-in token. Only the version job requests contents and PR write access. It creates or updates a PR and never approves or merges it. A separate job may write commit statuses, for the `CI` check of that PR. Only the staging job and the [extension's publish job](#publish-the-extension) request OIDC. Both npm packages trust `KaiSpencer/clickbox`, workflow `release.yml`, environment `npm-stage`, for staging only. Keep the environment restricted to `main` without required reviewers. No npm token is needed.

For manual recovery dispatch **Stage npm release** from main with the exact version in both manifests. Select one package to resume a partial batch. For a transient failure before staging, rerun only the failed jobs on the original run to reuse the tested artifacts. If the staging job itself failed, check what it staged as described below before you rerun it.

For an interrupted batch, use `npm stage list`, `npm stage view` and `npm stage download` with a maintainer session. Compare downloaded hashes with the original inventory. Select each missing package individually on the same reviewed commit. Stop if the rebuilt inventory differs. A staged version is already occupied. Never reject a stage automatically.

Only after separate approval, a maintainer runs `npm stage approve <stage-id>` with 2FA for each artifact. This publishes immediately. Approve clickbox first, then clickbox-cli. Confirm each registry version, integrity and dist-tag, then repeat the [getting started](../getting-started.md) flow in an empty directory using the published tag. For candidates specify the exact candidate version. Record the previous working tags and use a coordinated corrective version for defects.

### Interactive approval

After reviewing the artifacts, run `nub run stages` with an npm CLI supporting `npm stage` and an unlocked 1Password CLI. If the npm login is missing or expired, the command runs `npm login` and then continues. When its input or output is not a terminal it reports the problem instead. The private `@clickbox/dev` workspace uses the npmjs.org registry. Set `CLICKBOX_NPM_ITEM` to the 1Password item ID if the default title `npmjs.com` is ambiguous. Never put a password, token or OTP in that variable.

Use ↑/↓ to move, Space to toggle Yes/No and Enter to review. Check versions and tags carefully, especially older stages tagged `latest`. Select All includes every listed version. Review the publication order before confirming. Each package publishes in ascending semantic version order, so the highest selected version for each tag goes last. If a batch stops midway, earlier versions may already be live. Confirm with y to publish immediately. No leaves a stage pending. Piping the output only lists stages.

The command requests an OTP from 1Password before each approval, publishes the library before the CLI and stops on failure. Earlier approvals remain published. Check the registry before retrying.

## VS Code extension

The extension in `editors/vscode` has its own version. It starts whichever `clickbox-cli` the project has installed, so it does not need a release for each CLI version.

Add a changeset that names `clickbox-sql` for each change its users will notice. If a feature needs a new CLI, say which version. The **Version Packages** PR then raises the extension's version, alone or together with the npm packages. `nub run version:packages` keeps commit hashes and headings such as "Minor Changes" out of its changelog, because the changelog is a tab on the Marketplace page. The README is the store page, so check that it matches the version you release.

### Publish the extension

Merging a **Version Packages** PR that raises the extension's version starts these jobs in the **Stage npm release** workflow:

1. **verify** builds the `.vsix` once and keeps it as the `clickbox-sql` artifact with its SHA-256.
2. **Test the VS Code extension** installs that file in VS Code and checks it with the CLI from the same commit. If only the extension changed, it uses the published CLI with the version in `packages/cli/package.json`.
3. **Check that publishing needs approval** fails if the `vscode-marketplace` environment is missing, has no required reviewer or lets administrators bypass the approval. GitHub would otherwise create the environment without protection and publish straight away.
4. **Publish the VS Code extension** waits for your approval. The request can appear before npm staging has finished.

If the release includes npm packages, [publish them](#staging-and-approval) first. Then open the run, choose **Review deployments**, select `vscode-marketplace` and approve. The job checks that the matching `clickbox-cli` is on npm, tests the extension with it, checks the file's hash and uploads that file. It finishes when the Marketplace lists the version, which took eight minutes for 0.1.0.

| The job says | What to do |
| --- | --- |
| Publish clickbox-cli X first | Nothing was published. Publish the CLI, then rerun this job and approve again. |
| Already on the Marketplace | Nothing. The job passes without publishing. |
| Could not sign in to the Marketplace | Nothing was published. Check the Trusted Publishing policy below, then rerun this job. |
| The outcome is unknown | Check the [publisher page](https://marketplace.visualstudio.com/manage/publishers/clickbox). If the version is not there, rerun this job. |
| Could not confirm within 20 minutes | The upload was accepted. Check the publisher page for a verification error. Do not upload the file again. |

Rerun only the extension job, using the rerun button beside it. **Re-run failed jobs** would also repeat a failed npm staging job, which you must [reconcile](#staging-and-approval) first.

The job never uploads twice by itself. On a rerun, it first checks the Marketplace, and `vsce` refuses a version that is already uploaded, even if it is still being verified.

GitHub cancels a job that waits more than 30 days for approval, and a run can be rerun only within 30 days. After that, dispatch **Stage npm release** from main with package `clickbox-sql` and the version in `editors/vscode/package.json`. This builds and tests a new file from the latest main, so check first that main has no unreleased extension changes. Reject or cancel an older run that still waits for approval, because only one publish job runs at a time. If several runs queue behind it, GitHub cancels all but the newest. Rerun the publish job of a cancelled run if you still need its version.

### One-time setup

Do this before the first automated release. Until then the workflow stops before publishing.

1. In the repository, open **Settings → Environments** and create `vscode-marketplace`. Turn on **Required reviewers** and add yourself. Leave **Prevent self-review** off, because you may also be the person who merged. Turn off **Allow administrators to bypass configured protection rules**, which is on by default. Under **Deployment branches and tags**, choose **Selected branches and tags** and add `main`.
2. On the [publisher page](https://marketplace.visualstudio.com/manage/publishers/clickbox), open **Trusted Publishing**, expand **Create** and enter:

| Field | Value |
| --- | --- |
| Policy name | `Clickbox release` |
| Repository owner | `KaiSpencer` |
| Repository | `clickbox` |
| Workflow | `release.yml` |
| Environment | `vscode-marketplace` |

[Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) needs `@vscode/vsce` 4 or later on Node 22 or later. No Marketplace token is stored anywhere. Only the publish job can request a Marketplace credential.

### Build and test it locally

```sh
nub install --frozen-lockfile
nub run package:extension
node editors/vscode/test/release.mts editors/vscode/clickbox-sql-*.vsix clickbox-cli@latest
```

The last command opens VS Code with an empty profile. Set `CODE` if `code` is not on your PATH. To publish by hand instead, sign in to the publisher page, choose **Update** on the extension and upload the `.vsix`.

### Open VSX

The extension is not on Open VSX yet. Cursor and other editors install from there. The release workflow does not publish there. The first release needs an [Eclipse account](https://accounts.eclipse.org/user/register) with your GitHub username filled in and a signed publisher agreement, which you accept from the [Open VSX profile page](https://open-vsx.org/user-settings/profile). Create an [access token](https://open-vsx.org/user-settings/tokens), then publish from `editors/vscode` in zsh. Skip `create-namespace` after the first release.

```sh
read -s "OVSX_PAT?Open VSX token: " && export OVSX_PAT
npx ovsx@1.5.0 create-namespace clickbox
npx ovsx@1.5.0 publish "clickbox-sql-$(node -p 'require("./package.json").version').vsix"
unset OVSX_PAT
```

Delete the token afterwards. The listing shows as unverified until you [claim the namespace](https://github.com/EclipseFdn/open-vsx.org/issues/new/choose). Do that after the Marketplace release, because the form asks about a matching publisher there.
