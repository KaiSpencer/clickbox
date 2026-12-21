---
"clickbox-cli": patch
---

Name the clauses and columns that make a migration unsupported instead of blaming an unrelated DEFAULT or giving a general message. Explain parser limits, unsupported ALTER actions and names that need quoting. Syntax errors give the line and column and no longer quote the SQL, which could contain a password.
