---
"clickbox-cli": patch
---

Ignore `log_level` in `CLICKBOX_URL`. Before, `?log_level=ERROR` or lower turned on the logs of the ClickHouse client in commands such as `check --live`, `explain` and `migrate`, in the TypeScript mapper and in the language server. A failed query then printed the server's full error, including SQL text and parameter values, to the terminal and to CI logs. `INFO`, `DEBUG` and `TRACE` also wrote log lines to stdout, which broke `--json` output, the mapper and the language server. Clients that your application creates are not affected, and other URL parameters still work.
