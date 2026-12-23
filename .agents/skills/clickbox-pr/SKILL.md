---
name: clickbox-pr
description: Prepare or open a ClickBox pull request, including a draft or stacked PR. Use when getting a branch ready for a PR or creating one.
---

# Prepare a ClickBox pull request

Immediately before opening the PR, fetch the latest target branch from origin.
Use `main` unless the PR targets another branch, such as the parent of a stack.

Run `git merge-base --is-ancestor origin/<base> HEAD` with the actual target name.
If the branch is behind, incorporate the latest base, resolve conflicts, and
rerun affected checks. Preserve shared branch history. Verify ancestry again
and push the updated head before opening the PR.

If `main` advances after opening, do not merge it into the branch each time.
Update the branch once, right before its final review, and otherwise only when
it conflicts or `main` changed a file that the branch also changes. Every push
repeats CI and outdates the runs on other ClickHouse versions.

If three reviews in a row find blocking problems, stop fixing them one by one.
Simplify the design or split the PR first. Aim for less than about 1,500 changed
lines. The same reviewer can check fixes. A new reviewer reads the final version.

If the PR changes `packages/`, `e2e/`, `compatibility.json` or `pnpm-lock.yaml`,
start the runs on the minimum and newest ClickHouse yourself on the final commit.
CI only covers the reference version:
`gh workflow run canary.yml --ref <branch> -f version=<version>`.

Before merging, run `node scripts/merge-ready.mjs <number>`. It checks CI, the
runs on the minimum and newest ClickHouse, and what `main` changed since. The
review must name the commit that it prints. The `Require CI on main` ruleset
requires only the `CI` check, and GitHub does not require an updated branch.
