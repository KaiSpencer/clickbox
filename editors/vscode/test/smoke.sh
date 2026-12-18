#!/bin/sh
set -eu
unset ELECTRON_RUN_AS_NODE CLICKBOX_URL
cd "$(dirname "$0")/../../.."
profile=$(mktemp -d)
trap 'rm -rf "$profile"' EXIT
(cd editors/vscode && nub run build)
export CLICKBOX_TEST_RESULT="$profile/result"
"${CODE:-code}" --new-window --wait --disable-extensions --disable-workspace-trust \
  --user-data-dir="$profile/user" --extensions-dir="$profile/extensions" \
  --extensionDevelopmentPath="$PWD/editors/vscode" \
  --extensionTestsPath="$PWD/editors/vscode/test/smoke.cjs" "$PWD"
test -f "$profile/result"
echo 'Clickbox VS Code smoke passed'
