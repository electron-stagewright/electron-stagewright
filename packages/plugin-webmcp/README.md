# `@electron-stagewright/plugin-webmcp`

Experimental first-party plugin for Electron Stagewright that inspects, asserts, and invokes page-registered [WebMCP](https://webmachinelearning.github.io/webmcp/) tools on the active renderer surface.

## Requirements

- **Electron 45+ (Chromium 156+)** launched with `--enable-blink-features=WebMCP`.
- A **secure origin** (`http://127.0.0.1`, `http://localhost`, or `https://`). Chromium throws `SecurityError` when reading `document.modelContext` on `file://` pages where legacy `document.domain` is enabled.
- Loaded explicitly via `--plugin webmcp` (or `plugins: [webmcpPlugin]` in `createServer`).

## Tools

| Tool                 | Operation | Purpose                                                                                                                                 |
| -------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `webmcp_list`        | `query`   | List page-registered WebMCP tools on the active surface with `trust: "untrusted_app_content"`                                           |
| `webmcp_invoke`      | `command` | Validate `args` server-side against the tool's `inputSchema`, check for TOCTOU changes, and invoke the live tool with a bounded timeout |
| `webmcp_expect_tool` | `query`   | Assert a tool's registration, required arguments, properties, or declared `readOnlyHint`                                                |

## Security model

- Tool descriptions, schemas, and return payloads originate from untrusted application content and are tagged `trust: "untrusted_app_content"`.
- `webmcp_invoke` is always classified as a mutating `command` regardless of page-declared `readOnlyHint`.
- Arguments are validated server-side with fresh hardened Ajv instances (regex execution disabled, external/cyclic/explosive `$ref` and nested `$id` rejected) before any page handler runs.
- When the active document and a same-origin child frame register the same name, the document's own tool runs and the child's is reported in `shadowed_tools`; reach it with `electron_surfaces_list` and `electron_switch_surface`. Two tools with the same owner, several child-frame tools with none on the document, or a duplicate whose owner cannot be read fail closed with `webmcp.TOOL_AMBIGUOUS`.
- `webmcp_list` returns at most 200 tools and 384 KiB of serialized tool metadata. Past either cap it reports `truncated: true`, the `omitted` count, and a `next_actions` hint to narrow the list with `query`, a case-insensitive name substring.
- On transports reporting `supportsPinnedEvaluate` (Playwright, CDP), every renderer evaluation runs only while the surface the call resolved is still active; if another call switches surfaces meanwhile, the tool fails with `webmcp.SURFACE_NOT_ACTIVE` before any page code runs. Other transports get a re-read of the active surface right before each evaluation.
- If the resolved surface closes before `webmcp_invoke` reaches the page, the call fails with `SURFACE_CLOSED`, `SURFACE_NOT_FOUND` or `SURFACE_UNSUPPORTED` and nothing ran.
- On a child-frame surface, tools whose owning frame cannot be read are excluded and counted in `unowned_excluded`; they stay reachable from the top-level surface, and `webmcp_expect_tool` with `exists: false` will not confirm absence of a name one of them carries.
- When `webmcp_invoke` times out, it aborts the `signal` that the page handler receives as `{ signal }` in its second argument. If the handler ignores the signal, the page timers never fire, or the page replaced `AbortController` with a version that Chromium does not accept, the handler keeps running and can still apply its change, so the error always reports `outcome: "unknown"`: inspect the application state before retrying.
