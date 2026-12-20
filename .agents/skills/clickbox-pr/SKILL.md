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

If the base advances after opening, update the branch again before merging.
GitHub does not enforce this. The `Require CI on main` ruleset is disabled, so
confirm that every CI job passed on the current head before merging a PR that
targets `main`.
