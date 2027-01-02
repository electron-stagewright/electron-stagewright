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
- Arguments are validated server-side with fresh hardened Ajv instances (regex execution disabled, external/cyclic/explosive `$ref`, nested `$id` and `$async` rejected, at most 128 `$ref` expansions) before any page handler runs. Compiling the schema and checking the arguments run under a deadline of 1 second. It interrupts the validator and its generated code, but not the JavaScript engine while it parses that code, so the size of that code is limited too: `$ref` targets are copied into their references only while their total text is at most 16,000 characters, and a schema whose generated code passes 8,000,000 characters is refused with `webmcp.INVALID_SCHEMA`. Only a schema with thousands of checks under very long property names or paths gets that large. A costly call can still run somewhat past 1 second. Past the deadline, the call stops with `webmcp.INVALID_SCHEMA` and the handler does not run, so a valid but very costly call, such as `uniqueItems` over tens of thousands of objects, is refused too.
- When the active document and a same-origin child frame register the same name, the document's own tool runs and the child's is reported in `shadowed_tools`; reach it with `electron_surfaces_list` and `electron_switch_surface`. Two tools with the same owner, several child-frame tools with none on the document, or a duplicate whose owner cannot be read fail closed with `webmcp.TOOL_AMBIGUOUS`.
- `webmcp_list` returns at most 200 tools and 384 KiB of serialized tool metadata. Past either cap it reports `truncated: true`, the `omitted` count, and a `next_actions` hint to narrow the list with `query`, a case-insensitive name substring.
- Schema limits apply while a schema is read, not after: copying stops once it must exceed 64,000 bytes, and one `webmcp_list` call stops reading schemas once the 384 KiB response is full. A name that matches several tools returns candidates without schemas. Results are clipped to 32,000 characters in the renderer, before the transfer. An oversized schema is listed as `__stagewright_schema_too_large__`, and invoking that tool fails with `webmcp.INVALID_SCHEMA`. A schema with an own `__proto__` key also fails with `webmcp.INVALID_SCHEMA`, because a copy of it would validate less than the page published.
- Each call reads at most 10,000 registrations. Past that, responses carry `scan_truncated: true`, `webmcp_list` also reports `truncated: true`, and name lookups fail closed: one match returns `webmcp.TOOL_AMBIGUOUS`, and `webmcp_expect_tool` reports a name it did not find as `exists: "unknown"` instead of absent. The page has to register fewer tools; switching frames does not help, because Chromium lists the whole same-origin frame tree.
- On transports reporting `supportsPinnedEvaluate` (Playwright, CDP), every renderer evaluation runs only while the surface the call resolved is still active; if another call switches surfaces meanwhile, the tool fails with `webmcp.SURFACE_NOT_ACTIVE` before any page code runs. Other transports get a re-read of the active surface right before each evaluation.
- If the resolved surface closes before `webmcp_invoke` reaches the page, the call fails with `SURFACE_CLOSED`, `SURFACE_NOT_FOUND` or `SURFACE_UNSUPPORTED` and nothing ran.
- On a child-frame surface, tools whose owning frame cannot be read are excluded and counted in `unowned_excluded`; they stay reachable from the top-level surface, and `webmcp_expect_tool` with `exists: false` will not confirm absence of a name one of them carries.
- When `webmcp_invoke` times out, it aborts the `signal` that the page handler receives as `{ signal }` in its second argument. If the handler ignores the signal, the page timers never fire, or the page removed `Request` or replaced `AbortController` with a version that Chromium does not accept, the handler keeps running and can still apply its change, so the error always reports `outcome: "unknown"`: inspect the application state before retrying.
