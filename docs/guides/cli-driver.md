# Drive Electron from the CLI and export Playwright specs

Use the CLI driver when you want zero MCP manifest overhead in shell scripts, CI pipelines, or
CLI-native coding agents. Both `call` and `exec` run through the same configured dispatcher,
`--app-root` confinement, and teardown guarantees as the MCP server.

## Run a single tool call (`call`)

```bash
electron-stagewright call electron_doctor '{}' --app-root "$PWD"
```

Read complex arguments from a file or stdin with `--args-file`:

```bash
electron-stagewright call electron_status --args-file - <<< '{}'
```

`call` writes the raw JSON envelope to stdout, logs diagnostics to stderr, closes any launched
Electron session before exiting, and returns exit code `0` on `ok: true`, `1` on tool/runtime
failure, or `2` on usage error.

## Run a multi-step script (`exec`)

`exec` keeps a single Electron session alive across all steps in a JSON array (or an object with a
`steps` array, including `stagewright-replay` files) and always closes the app when finished or
interrupted with `SIGINT`/`SIGTERM`.

```bash
electron-stagewright exec - --app-root "$PWD" <<'EOF'
[
  { "tool": "electron_launch", "args": {} },
  { "tool": "electron_snapshot", "args": { "sessionId": "$session", "format": "text" } },
  { "tool": "electron_expect_text", "args": { "sessionId": "$session", "selector": "h1", "contains": "Ready" } },
  { "tool": "electron_stop", "args": { "sessionId": "$session" } }
]
EOF
```

Use `"$session"` or `"$last.session_id"` anywhere inside `args` to reference the most recently
returned `session_id`, or declare `"captureSession": "$stagewright.session.1"` on a launch step to
address multiple sessions explicitly. By default `exec` stops on the first failed step; pass
`--continue-on-error` to run every step regardless.

To tear down multiple sessions inside one `exec` script (or one MCP server), pass `"all": true` to
`electron_stop` or `electron_detach`. Because `call` starts a fresh server per invocation, `all: true`
applies only to sessions managed by the current `exec` script or MCP server — never to apps owned by
other processes. Pair `--continue-on-error` with a final cleanup step so multi-session scripts tear
down cleanly even when an earlier assertion fails:

```bash
electron-stagewright exec - --app-root "$PWD" --continue-on-error <<'EOF'
[
  { "tool": "electron_launch", "args": {} },
  { "tool": "electron_launch", "args": { "allowMultiple": true } },
  { "tool": "electron_expect_text", "args": { "sessionId": "$session", "selector": "h1", "contains": "Ready" } },
  { "tool": "electron_stop", "args": { "all": true } }
]
EOF
```

## Export a trace or replay spec to `@playwright/test`

Promote a recorded JSONL trace directly to a runnable `@playwright/test` Electron spec via
`trace_promote` with `format: "playwright"`:

```json
trace_promote { "path": "/tmp/login.jsonl", "format": "playwright", "out": "/tmp/login.spec.ts" }
```

Or convert a checked-in `stagewright-replay` JSON specification offline from the CLI without
launching Electron:

```bash
electron-stagewright-replay tests/login.replay.json --emit-playwright tests/login.spec.ts
```

Sensitive v2 parameters are never hardcoded into the generated `.spec.ts`; they resolve from
`process.env.STAGEWRIGHT_PARAM_<NAME>` at runtime. `electron_launch` `env` values resolve from
`process.env.STAGEWRIGHT_ENV_<KEY>` and reach only the launch that recorded them, unless the value is
harmless enough to write: empty, a number, a boolean, or a common environment or log-level word such
as `staging` or `debug`. An entry whose name looks like a secret is written only when it is empty. A
`// TODO:` names each variable to set, and the test stops with an error while one is missing.
Everything outside `env`, such as launch `args` or typed text, is written as recorded: declare it as
a sensitive parameter to keep it out of the file.

Export summaries partition every step into `translated_steps`, `partial_steps` (runnable Playwright
statements paired with one or more `// TODO:` annotations for untranslatable options, snapshot
`ref` locators, missing launch entries, or runtime env placeholders), and `commented_steps`
(diagnostic, plugin-only, or unsupported steps preserved as comments so nothing disappears
silently). Visibility-filtered `electron_expect_count` exports emit `locator.filter({ visible })`,
which requires `@playwright/test` `>= 1.51.0`.

Traces recorded with `electron_launch({})` under `--app-root` keep the auto-detected entry relative to
the project root, also in `app.main` when promoted to a replay spec. Run the exported Playwright spec
from the project root so that path resolves. The JSONL trace still holds the full launch response,
including its absolute `detected_main`. Adding `detected_main` to the trace plugin's `redact` config
drops both, and the export then asks for the entry with a `// TODO:`.
