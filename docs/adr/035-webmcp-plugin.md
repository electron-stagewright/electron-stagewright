# ADR-035: Experimental WebMCP plugin (`@electron-stagewright/plugin-webmcp`)

- **Status:** Accepted
- **Date:** 2026-12-21
- **Related:** [ADR-004](./004-plugin-model.md), [ADR-005](./005-snapshot-schema-v1.md), [ADR-011](./011-operation-timeout.md), [ADR-014](./014-security-posture-and-threat-model.md), [ADR-021](./021-tool-profiles-and-manifest-budgets.md), [ADR-022](./022-renderer-surface-targeting.md)

## Context

Electron 45 (Chromium 156) ships an experimental Blink implementation of the W3C WebMCP API on `document.modelContext` behind `--enable-blink-features=WebMCP`. Electron applications that expose structured page-registered tools can let agents inspect contracts and trigger domain operations directly alongside accessibility-tree verification.

Empirical verification against Electron 45.7.0 (Chromium 156.0.8078.129) and the W3C WebMCP Editor's Draft surfaced four constraints:

1. **API surface and specification drift:** Chromium 156 exposes `document.modelContext` (`registerTool`, `getTools`, `executeTool`), whereas the W3C Editor's Draft moves registration to `window.toolManager.registerTool` and execution to `tool.execute(args, { signal })`. Legacy `navigator.modelContext*` globals do not exist in Chromium 156.
2. **`file://` `SecurityError`:** Reading `document.modelContext` on a `file://` page (where legacy `document.domain` is enabled) throws `SecurityError`. Secure origins (`http://127.0.0.1`, `http://localhost`, `https://`) work without extra headers.
3. **No browser-side argument validation:** Blink passes `args` straight to the page handler without validating them against `inputSchema`.
4. **Same-origin iframe collisions and browsing-context leakage:** In Chromium 156, `document.modelContext.getTools()` returns tools across the entire same-origin frame tree even when called inside a child iframe, exposing `tool.window` (rather than `tool.source`) as the owning `Window`.

## Decision

1. **Opt-in first-party plugin (`@electron-stagewright/plugin-webmcp`):**
   - Ship WebMCP support under the `webmcp` namespace (`--plugin webmcp`), exposing three `[Experimental]` tools: `webmcp_list` (`query`), `webmcp_invoke` (`command`), and `webmcp_expect_tool` (`query`), plus 11 registered `webmcp.*` error codes.
   - Keep `@electron-stagewright/core` at **0 new tools and 0% manifest BPE growth** across all five core profiles (ADR-021) while WebMCP remains behind an experimental Chromium flag.
2. **Opt-in snapshot detection (`webmcp_available`):**
   - Add an opt-in `detectWebMcp?: boolean` flag to `WalkArg` in `renderer-entry.ts` that probes `typeof document.modelContext?.getTools === 'function'` inside a `try/catch` (swallowing `SecurityError` on `file://` pages).
   - Only `electron_snapshot` enables `detectWebMcp: true`, strips `webmcp_available` before writing to `SnapshotStore` (preserving `SnapshotJsonSchema` with `additionalProperties: false` per ADR-005), and echoes `webmcp_available: true` in the response envelope only when present. Other `runWalk` callers (`find`, `count`, `target`) never see extra properties.
3. **Dual-API renderer adapter over fixed bodies:**
   - Use fixed renderer bodies over `session.evaluate('renderer', ...)` (requiring `supportsRendererEval`, not `--allow-eval`, per ADR-014).
   - Detect via `document.modelContext.getTools` and invoke by preferring `tool.execute(args, { signal })` with fallback to `document.modelContext.executeTool(tool, args)`.
   - Filter by exact tool name before applying the 200-tool response cap so `webmcp_invoke` and `webmcp_expect_tool` remain accurate on pages registering >200 tools.
4. **Active-surface policy without global mutation (ADR-022 §3):**
   - Never call `activateSurface` implicitly. If `surfaceId` is supplied and differs from the active surface, fail closed with `webmcp.SURFACE_NOT_ACTIVE`.
   - When multiple tools on the active surface share a name (for example, parent document plus a same-origin iframe), fail closed with `webmcp.TOOL_AMBIGUOUS` and direct the agent to `electron_surfaces_list` and `electron_switch_surface` instead of introducing brittle positional iframe indices.
5. **Fail-closed security and validation posture:**
   - Tag tool metadata, schemas, and return payloads with `trust: "untrusted_app_content"` and an explicit warning.
   - Always classify `webmcp_invoke` as a mutating `command` (`enforced_operation_type: "command"`) regardless of page-declared `readOnlyHint`.
   - Validate `args` server-side before invoking using a fresh `Ajv` (Draft-07) or `Ajv2020` (Draft 2020-12) instance per call (eliminating `$id` collisions), stripping root `$schema` after dialect selection so both `http://` and `https://` URIs compile cleanly, disabling untrusted regex execution (`pattern` removed, `patternProperties` rejected fail-closed at compile time via `code.regExp`), and rejecting oversized/deep schemas, external, percent-encoded, or nested-`$id`-relative `$ref`, `$dynamicRef`/`$recursiveRef`, cyclic `$ref`, and exponential `$ref` graphs (`webmcp.INVALID_SCHEMA`).
   - Re-verify canonical `inputSchema` serialization inside the renderer immediately before execution (`webmcp.TOOL_CHANGED`) to prevent TOCTOU drift.
   - Enforce a bounded renderer-side timeout (`timeoutMs`, default 30s, max 60s — below the 120s ADR-011 backstop) that aborts the `AbortController` and returns non-retryable `webmcp.INVOCATION_TIMEOUT` (`outcome: "unknown"`), backed by a server-side timer at `timeoutMs` + 1s for pages whose timers never fire. Bound/normalize return payloads inside the renderer before crossing IPC, and re-apply the text, schema-size, and result caps on the server because the renderer bodies run in the page's main world.

## Alternatives Considered

- **Register `electron_webmcp_*` directly in `@electron-stagewright/core`:** Rejected for now because WebMCP requires an experimental Chromium flag and an unfinalized W3C draft; adding three core tools would increase manifest BPE for every user who does not enable WebMCP.
- **Integrate via CDP `WebMCP.*` protocol events:** Deferred. `document.modelContext.getTools()` and `executeTool()`/`tool.execute()` provide on-demand inspection and invocation without maintaining per-frame event subscriptions across transports. Can be reconsidered if Chromium restricts `document.modelContext` to DevTools.
- **Accept positional iframe selectors (`iframe[0]`):** Rejected per ADR-022 because positional frame indices drift across navigations and dynamic DOM changes.

## Consequences

- Zero impact on core tool profiles, manifest BPE budgets, or `SnapshotJsonSchema`.
- Real-Electron E2E coverage verifies `PlaywrightElectronTransport` on Electron 45+ with and without `--enable-blink-features=WebMCP`, including same-origin iframe collision recovery via `electron_switch_surface`. CDP execution remains explicitly documented as unverified E2E until a dedicated CDP smoke test is added.
- Promoting WebMCP tools into `core` remains a clean future step once Chromium ships WebMCP enabled by default and the W3C specification stabilizes.

## Status Update (2026-12-21) — frame ownership

Decision 4's second bullet is narrowed. Failing closed on every duplicate name made a host tool unreachable whenever a same-origin child frame reused its name, because switching surfaces only reaches the child.

- **Own document first:** among tools with the requested name, the one whose owner window is the active surface's `window` is selected. Same-named tools from descendant frames are returned as `shadowed_tools` candidates. `webmcp.TOOL_AMBIGUOUS` remains for two tools with the same owner, for several descendant tools when the active document registers none, and whenever a same-named tool's owner cannot be read, since it could sit on either side. `webmcp_invoke` re-checks the owner class before executing and returns `webmcp.TOOL_CHANGED` if the selection moved between the document and a descendant.
- **Unreadable ownership below the top level:** on a child-frame surface, a tool with no readable owner (no `window` or object `source`, no `parent`, or a throwing accessor) could belong to an ancestor, so it is excluded rather than treated as in-subtree. Responses report the count as `unowned_excluded`, and `webmcp.TOOL_NOT_FOUND` / `webmcp.EXPECTATION_FAILED` point the agent to the top-level surface. `webmcp_expect_tool` with `exists: false` fails instead of matching when an excluded tool carries the requested name. Exclusion was chosen over a new error code because it keeps the owned tools on that surface usable, and the count still tells the agent why a tool is missing. Top-level surfaces keep including such tools.

## Status Update (2026-12-21) — surface pinning and list size cap

- **Pinned evaluation:** every renderer evaluation the plugin makes passes `expectedSurfaceId` (see the ADR-003 status update of the same date), so it runs only while the surface the call resolved is still active. A surface switch by a concurrent call now fails the call with `webmcp.SURFACE_NOT_ACTIVE` before the invoke body reaches the page, instead of running it on the newly selected surface while reporting the old `surface_id`. On a transport without `supportsPinnedEvaluate` the plugin passes no pin and keeps its own re-read of the active surface right before each evaluation, which narrows that gap without closing it. A pinned invoke whose surface closed or became unsupported first fails with the transport's `SURFACE_CLOSED`, `SURFACE_NOT_FOUND` or `SURFACE_UNSUPPORTED`, because no page code ran; only a failure during execution reports `outcome: "unknown"`.
- **List size cap:** after the 200-tool cap, `webmcp_list` keeps tools in order while their serialized size stays within 384 KiB (`MAX_LIST_RESPONSE_BYTES`), so a page cannot grow one response without bound; a maximal 64 KB schema still fits. Past 50,000 characters the core ships the response as text only, without `structuredContent`. A truncated response carries `omitted` and a `next_actions` hint, and the new optional `query` input (a case-insensitive name substring, applied in the renderer before either cap) narrows the list.

## Status Update (2026-12-24) — budgets during traversal

The size caps measured a finished `JSON.stringify` string, so a page could make the renderer and the server copy, serialize and transfer a schema of any size before it was refused. Existing limits and error codes are unchanged; they now apply while the value is read.

- **Schemas:** the renderer copy and the server copy charge a budget of 64,000 with a lower bound of the JSON length and stop when it runs out. A schema that fits is never refused by the budget, and the exact UTF-8 check still follows on the bounded copy. Each value is charged its real minimum (quotes, brackets, commas, keys), so the budget also bounds the number of nodes and there is no separate node limit. An oversized schema becomes the placeholder `__stagewright_schema_too_large__`, which `webmcp_invoke` rejects with `webmcp.INVALID_SCHEMA`.
- **Listing total:** the renderer counts the serialized bytes of each described tool and stops at the first one that would take the list past `MAX_LIST_RESPONSE_BYTES`. That is the tool the server cap would drop too, so the same tools are listed, and `total` still counts the rest. The server bounds tools one at a time under its own total and also stops after measuring one response worth of schemas that the renderer should have replaced. An earlier stop on characters was rejected because it hid tools whose schemas end up as a placeholder.
- **Ambiguous names:** a name lookup that matches several tools returns at most 20 candidates and reads no schema.
- **Own `__proto__` keys:** assigning one sets the copy's prototype, which Ajv reads and the size and `$ref` checks do not. Such a schema is now refused in the renderer and on the server instead of being validated without that key.
- **Fingerprint:** the schema sent for validation and the drift fingerprint come from one copy, so a nested getter cannot show a lenient schema to one and a strict schema to the other. Equal fingerprints mean equal bounded copies, up to key order, and the server validated that copy. Two oversized schemas share a fingerprint, which is safe because their placeholder never passes validation.
- **Validation deadline:** counting references (`MAX_REF_EXPANSIONS`) did not bound the cost of a schema, and limits on its shape kept missing cases, because the cost also depends on the arguments. Ajv's compile and validate steps now run together under one deadline of 1 second (`VALIDATION_DEADLINE_MS`). They stay on the server thread, in a `node:vm` script whose `timeout` interrupts Ajv, its generated code and regex matching. The context is only a way to get that timeout, not a sandbox. A stopped validation returns `webmcp.INVALID_SCHEMA` before any page handler runs, and so does an error thrown while validating. Each call builds its own Ajv instance, so an interrupted one is discarded. A worker thread was rejected: it needs its own packaged entry file, and Node's permission model refuses workers by default.
- **`$ref` targets:** Ajv inlines targets of up to 100 keywords (`inlineRefs: 100`) and compiles larger ones once. Inlining every target generated a large one again for each reference (over 1 GB in 2 seconds). Inlining none made ordinary failing lists slow, because Ajv copies its error list on each failing call. The checks for encoded references, nested `$id` and dynamic references now also cover targets outside the known schema keywords, where Ajv could follow a reference that the verifier had read differently.
- **Results:** the server re-check of a result aborts at the limit. A result object that is over it, or that cannot be serialized, is replaced by a placeholder with `truncated: true`. The renderer already serializes honest results and clips them before the transfer, so only a page that patched its builtins sees this. A handler that returns JSON text within the limit whose parsed value would serialize past it (`1e20` grows to 21 digits) gets the text back unparsed.
- **Registration scan:** a call reads at most 10,000 registrations (`MAX_SCANNED_TOOLS`) and reports `scan_truncated: true` past that. An unread registration could carry the requested name, so a single match returns `webmcp.TOOL_AMBIGUOUS` and `webmcp_expect_tool` reports a name it did not find as `exists: "unknown"` and fails. The cap is well above the 200-tool response cap because decision 3 keeps name lookup accurate on pages with more than 200 tools.

Limits that remain: a page can still block or exhaust its own renderer (up to 200 oversized schemas are each read up to the limit, and a result is serialized in full before it is clipped), or patch builtins so a renderer body returns a huge payload, which the transport decodes before the plugin sees it. Listing the keys of one huge flat object is still linear inside the engine; only reads, copies and output are bounded. The validation deadline bounds time, not memory: collecting errors over thousands of array items reached about 1.1 GB before it stopped, and that memory is released afterwards. The deadline is wall-clock time, so a heavily loaded machine can refuse a schema close to the size limit.
