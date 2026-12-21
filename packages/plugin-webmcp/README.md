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
- Duplicate tool names across same-origin iframes fail closed with `webmcp.TOOL_AMBIGUOUS`; select the target iframe explicitly with `electron_surfaces_list` and `electron_switch_surface`.
