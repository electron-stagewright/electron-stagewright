# ADR-006: Error Code Registry and Agent-UX Response Envelope

- **Status**: Accepted
- **Date**: 2026-05-26
- **Deciders**: johnny4young

## Context

An MCP server exposes tool calls to AI agents. When a tool fails, the response shape governs whether the agent can recover or simply gives up. Surveying the prior art in the Electron-MCP space:

- **`mesomya/electron-driver` (v0.3.1)** ships ~39 tools but only ~4 distinct error codes (`NOT_RUNNING`, `ALREADY_RUNNING`, `FILE_NOT_FOUND`, `BAD_ARGUMENT`). Every other failure surfaces a generic `ERROR` with a human-readable string. Agents must parse prose to branch on failure modes.
- **`halilural/electron-mcp-server`** returns mixed shapes — sometimes `{ ok: false, message }`, sometimes a bare string, sometimes a thrown exception. Agents cannot rely on a stable contract.
- **`laststance/electron-mcp-server` (v2.0)** added structured codes in its v1→v2 split. Their source-level comment (paraphrased) captures the design rationale we adopt verbatim: callers MUST declare the operation type explicitly so eval routing fails closed — a missing field would otherwise route user-controlled JS through the command validator and skip the eval validator entirely.

The agent-end-user feedback round on 2026-05-26 (captured in [ADR-007](./007-agent-native-ux-principles.md)) made the design contract explicit:

- **Principle 1** — tool descriptions embed possible error codes inline so agents see them at tool-selection time.
- **Principle 2** — every response carries `_meta.estimated_tokens` so agents can budget in real time.
- **Principle 3** — error responses carry `hint`, `next_actions`, and `similar_refs` so the agent has a concrete recovery path without re-querying the world.
- **Principle 10** — machine-readable error semantics (stable codes, `retryable` boolean, HTTP-equivalent status) so agents branch on data, not prose.

ADR-006 is the implementation contract that makes those four principles concrete: a central, machine-readable error code registry plus a stable response envelope shape, threaded through a Zod-typed routing layer so the security-critical pieces fail closed by default.

## Decision

### 1. Central error code registry

Every error response from every Electron Stagewright tool MUST reference a code from a central registry exported from `@electron-stagewright/core`:

```ts
export const ERROR_CODES = {
  NOT_RUNNING: { http: 409, retryable: false, hint: 'Call launch first.' },
  REF_NOT_FOUND: { http: 404, retryable: false, hint: 'Call snapshot first.' },
  ELEMENT_NOT_VISIBLE: {
    http: 409,
    retryable: true,
    hint: 'Wait for the element to become visible.',
  },
  // ...
} as const satisfies Record<string, ErrorCodeDefinition>

export type ErrorCode = keyof typeof ERROR_CODES
```

Constraints baked into the design:

- **Codes are SCREAMING_SNAKE_CASE** — easy to grep, stable across versions, conventional for protocol-level identifiers.
- **Each code carries `retryable: boolean`** so agents implement retry policy without parsing prose. Time-sensitive failures (transport drops, timeouts) are retryable; state-sensitive failures (element disabled, missing ref) are not.
- **Each code carries `http: number`** — forward-looking for the eventual REST gateway, today an additional categorisation signal.
- **Each code carries `hint: string`** — the default human-readable suggestion. Tools may override per-call via the `message` argument of `makeError(code, opts)`.
- **New codes require an ADR amendment.** A Status Update block appended to this ADR documents the addition.
- **A mirror test enforces the invariant at build time.** Adding a `code: 'X'` literal to a source file without registering `X` causes `errors-mirror.test.ts` to fail.

### 2. Response envelope shape

Every tool returns one of two shapes, discriminated by `ok`:

```ts
interface ErrorResponse {
  readonly ok: false
  readonly error: string // human-readable; may change between releases
  readonly code: ErrorCode // stable; agents branch on this
  readonly hint: string // registry default, possibly overridden
  readonly next_actions?: readonly string[]
  readonly similar_refs?: readonly SimilarRef[]
  readonly details?: Record<string, unknown> // structured diagnostics
  readonly retryable: boolean // mirrored from registry
  readonly http: number // mirrored from registry
  readonly _meta: ResponseMeta
}

type SuccessResponse<T extends object> = T & {
  readonly ok: true
  readonly _meta: ResponseMeta
}

interface ResponseMeta {
  readonly estimated_tokens: number // char/4 heuristic v1; tiktoken-grade lands with the benchmark suite
  readonly elapsed_ms: number
  readonly session_id?: string // wired by the dispatcher once session lifecycle lands
}
```

The envelope is computed in-process before the MCP transport serialises it; the transport layer is responsible only for the protocol-specific wire format.

### 3. Operation-type discriminator (internal manifest metadata)

Every tool declares its operation type as a Zod-validated field on its **internal manifest entry**, NOT as part of the agent-facing input schema. ADR-007 commits to granular per-action tools (`electron_click`, `electron_eval_main`, …), so the dispatcher already knows the operation type from the tool name; the agent never sees, declares, or passes this field.

```ts
export const OperationTypeSchema = z.enum([
  'command', // state-changing: click, type, key, drag, scroll
  'query', // state-reading non-eval: get_text, get_value, get_attribute, exists
  'eval', // arbitrary JS evaluation: eval_main, eval_renderer
  'screenshot', // image capture
  'logs', // console / network / IPC log retrieval
  'window_info', // structural inspection
])

interface ToolDefinition {
  readonly name: string
  readonly inputSchema: z.ZodTypeAny // agent-facing — does NOT include operationType
  readonly operationType: OperationType // internal metadata
  readonly handler: ToolHandler
}
```

The dispatcher reads each tool's declared type from the manifest at boot time and routes the payload through one of two validators:

- `operationType: 'eval'` → `validateEvalContent` (DANGEROUS_EVAL_KEYWORDS blocklist; AST inspection lands with the forthcoming threat-model ADR).
- Everything else → `validateCommandContent` (lighter input-shape checks).

The "fails closed" property is preserved, but enforced at **registration time** rather than per-call: a tool whose manifest entry lacks an operationType — or declares an invalid one — fails `OperationTypeSchema.parse(toolDef.operationType)` and refuses to register. The server cannot start with a mis-classified tool, so no agent input can ever reach a validator without a declared type behind it.

### Why not surface the discriminator to the agent

A previous draft of this ADR required the agent to include `operationType` in every tool call. That design was reverted because it contradicts ADR-007 Principle 1 (granular tools beat macro-tool selectors): asking the agent to mirror metadata the dispatcher already owns (a) introduces a class of avoidable agent errors (typos, hallucinated values), (b) burns tokens per call for redundant information, and (c) makes the fails-closed contract theatrical — a confused agent could declare `'command'` for an eval tool and bypass the blocklist entirely. Boot-time manifest validation is strictly safer and cheaper.

### 4. Zod-driven schema pipeline

Every tool's input schema is defined in Zod (`zod ^3.23.0` runtime dep on the core package). The same Zod schema:

1. Validates the incoming payload at request time.
2. Drives TypeScript type inference at compile time via `z.infer<typeof Schema>`.
3. Converts to MCP JSON Schema via `zod-to-json-schema` (devDep) at server initialisation time, so the `tools/list` response the agent sees agrees with what the server validates.

Single source of truth for the three surfaces; drift becomes a compile error rather than a runtime mystery.

### 5. Plugin error code namespacing

Core ships only un-namespaced codes (`NOT_RUNNING`, `REF_NOT_FOUND`, …). Plugins register their own codes via the plugin loader API (`registerPluginErrorCodes` through the ADR-004 plugin loader contract). Plugin codes surface as `production.NOTARIZATION_FAILED` so agents can tell which plugin produced the failure without parsing the message.

The mirror test now scans plugin packages too: every `makePluginError('<ns>.<KEY>', …)` literal must name a key declared by that package's `errorCodes` manifest object.

## Rationale

### Why a central registry, not per-tool codes

A tool-local code namespace is the path of least resistance — every tool author invents codes as failures surface. The cost is that two tools end up with `ELEMENT_NOT_VISIBLE` and `ELEMENT_INVISIBLE` for the same failure, and agents have to learn both. A central registry forces the design conversation up front and produces a small, memorable set of codes the agent learns once.

### Why a mirror test, not a lint rule

ESLint custom rules require AST-aware authoring and add a maintenance surface (the rule itself needs tests, can have false positives, and must travel through the ESLint plugin lifecycle when TypeScript upgrades). A vitest mirror test is a single file that reads the source and asserts an invariant — the failure mode is a clear test name pointing at the unregistered code. Cheaper to maintain, easier to extend to plugins.

### Why char/4 token estimation for v1

Char/4 is the standard back-of-envelope estimate that works within ~10-20% on English prose for GPT-class and Claude-class tokenizers. It avoids pulling tiktoken or `@anthropic-ai/tokenizer` as a runtime dep (both add ~5-10 MB to the install footprint). Benchmark-only reporting uses a model-accurate tokenizer in the bench package; the server-side `estimateTokens(payload)` signature remains dependency-free and heuristic.

### Why the eval validator stub ships in this slice

Two reasons:

1. **The routing CONTRACT is the security surface, not the validator body.** Once `routeByOperationType` exists and is the single entry point, the first tool implementation can fill in `validateEvalContent`'s body without re-litigating where the seam lives. The seam's existence is what makes the system fail-closed.
2. **Even the v1 minimal blocklist has value.** It blocks the obvious foot-guns (`process.exit`, `require(`, `Function(`, `__proto__`, `child_process`) before an eval payload reaches the transport. The eval tools require an eval-policy opt-in (`--allow-eval` or a target-specific variant); ADR-014 now layers structural inspection on top of this seam.

### Why Zod, not a hand-rolled validator

Zod is already pulled transitively by `@modelcontextprotocol/sdk`. Pinning it as a direct runtime dependency (`^4.x` in the current package) clarifies the version contract. Hand-rolling validators duplicates effort that Zod handles better, and `z.infer` gives TypeScript types from the schema for free.

## Alternatives considered

| Alternative                                                  | Why rejected                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Per-tool error code namespaces**                           | Two tools end up with synonymous codes for the same failure; agents have to learn both. Central registry forces the design conversation up front.                                                                                                                                         |
| **HTTP status codes only, no string codes**                  | HTTP codes are too coarse (404 covers REF_NOT_FOUND, SELECTOR_NO_MATCH, FILE_NOT_FOUND). Agents need finer-grained branching than 5 status families allow.                                                                                                                                |
| **String error codes without `retryable` boolean**           | Agents have to maintain their own table of "is this code retryable" — the table drifts, the agent gets it wrong, retry storms happen. Inlining `retryable` in the response is one bit of metadata that eliminates an entire class of agent bugs.                                          |
| **ESLint rule instead of a mirror test**                     | More maintenance surface (rule itself needs tests, can have false positives, travels through the ESLint plugin lifecycle). The mirror test is one file with a clear failure message.                                                                                                      |
| **TypeScript Compiler API for the mirror v1**                | Strictly more precise than regex, but ~80 LOC of code for a 1-2-file scan today. Regex is good enough until the lifecycle tools land roughly fifteen tool implementations; the upgrade path can be re-evaluated then.                                                                     |
| **tiktoken for runtime `estimateTokens`**                    | Adds 5-10 MB to the install. Char/4 is within 10-20% on English prose, which is sufficient for server budget heuristics. Benchmark-only token accounting can use a precise tokenizer without adding runtime weight.                                                                       |
| **Make `operationType` optional with a server-side default** | Defeats the purpose. The fail-closed property comes from the field being required AND undefined-by-default failing the validation step. An optional field with a default routes through the looser validator silently when callers omit it — the exact failure mode this design prevents. |
| **Lift the envelope shape into Zod schemas**                 | Increases boilerplate without runtime payoff. The envelope is constructed by the dispatcher, never deserialised from untrusted input. Type-level interfaces are sufficient.                                                                                                               |

## Consequences

- **Every new error code is an ADR-006 amendment.** A Status Update block at the bottom of this ADR captures additions; the mirror test enforces that nothing slips into source without being registered.
- **Tool descriptions must embed possible error codes** (per ADR-007 Principle 1). The dispatcher's `tools/list` response includes the inline error-code documentation in each tool's description field.
- **The envelope shape is stable; additions are non-breaking.** Adding a new field to `_meta` or a new optional field to `ErrorResponse` is permitted. Removing or renaming a field is a breaking change requiring an ADR amendment.
- **`estimated_tokens` is an estimate, not a measurement.** The v1 char/4 heuristic is documented as such. Agents that budget on exact token counts will need to revisit when the benchmark suite lands a tokenizer-accurate implementation; their existing logic remains correct (the field name and contract do not change).
- **Plugin error codes are namespaced with a `pluginName.` prefix.** The concrete registration API lands with the plugin loader; core never owns plugin codes.
- **The eval validator is defence-in-depth.** Eval tools are already hidden unless the eval policy permits their target, and visible eval payloads pass the substring blocklist plus the structural AST guard from ADR-014. The routing seam is in place; the validator body is the part that grows.
- **The format gate is now blocking.** `pnpm format:check` joined `pnpm verify` as part of this slice; the umbrella now runs lint + typecheck + test + build + format:check.

## Related decisions

- [ADR-001](./001-naming-and-license.md) — Naming and License. ADR-006 ships under the same MIT terms; no contributor agreement required for adding codes.
- [ADR-002](./002-runtime-and-language.md) — Runtime and Language Choice. The registry leans on ADR-002's strict-plus TypeScript profile: `noUncheckedIndexedAccess` means `ERROR_CODES[code]` returns a narrowed type when `code` is `ErrorCode`, no `T | undefined`; `exactOptionalPropertyTypes` shapes the `MakeErrorOptions` ergonomics.
- [ADR-007](./007-agent-native-ux-principles.md) — Agent-native UX principles. Principles 1, 2, 3, and 10 are direct dependencies of this ADR. ADR-006 is the implementation; ADR-007 is the rationale.
- [ADR-003](./003-transport-abstraction.md) — Transport abstraction. Returns registered codes (`TRANSPORT_UNSUPPORTED`, `CDP_DISCONNECTED`, `INJECT_FAILED`) from transport failures and stubs.
- [ADR-004](./004-plugin-model.md) — Plugin model. Defines plugin-code registration and namespacing.
- [ADR-014](./014-security-posture-and-threat-model.md) — Security posture and threat model. Records the eval trust boundary, per-target eval authorization, content-hash audit, and structural eval inspection.

## References

- `packages/core/src/errors/registry.ts` — the registry itself.
- `packages/core/src/errors/envelope.ts` — `ErrorResponse`, `SuccessResponse`, `makeError`, `makeSuccess`, `estimateTokens`, `getSessionId`.
- `packages/core/src/errors/operation-type.ts` — the discriminator, the validator stubs, the routing entry point.
- `packages/core/tests/errors-mirror.test.ts` — the build-time enforcement.
- [Zod documentation](https://zod.dev/).
- [zod-to-json-schema](https://github.com/StefanTerdell/zod-to-json-schema).

## Status Update (2026-05-29) — added `WAIT_TIMEOUT`

The wait tools introduce a first-class "the awaited condition did not hold within the budget" outcome. Added one code to the registry:

- **`WAIT_TIMEOUT`** — `http: 408`, `retryable: true`, hint: raise `timeoutMs` or recheck the condition. Returned by the wait tools when a bounded renderer poll expires; `wait_for_state` additionally carries the last observed state under `details.last_state` so the agent sees which flag never matched. Retryable because the condition may hold on a later attempt. The mirror test (`errors-mirror.test.ts`) registers the code transitively — it is referenced as `code: 'WAIT_TIMEOUT'` in `tools/wait/poll.ts`.

## Status Update (2026-06-02) — plugin codes realised; `ErrorResponse.code` widened

ADR-004 (Plugin model) implements the plugin-code design anticipated in §5. Two consequences for this ADR:

- The decision-section `ErrorResponse` snippet shows `readonly code: ErrorCode`. The implemented type is now `readonly code: ResponseCode`, where `ResponseCode = ErrorCode | (string & {})` — core codes keep their literal autocomplete while namespaced plugin codes (`<plugin>.CODE`) are also valid. No exhaustive `switch` over `code` exists, so the widening is non-breaking. Core `ERROR_CODES` and the `ErrorCode` union are unchanged.
- `registerPluginCodes` is realised as `registerPluginErrorCodes(namespace, codes)` plus `lookupErrorCodeDefinition` / `unregisterPluginErrorCodes` in `errors/registry.ts`. Plugin codes live in a runtime map separate from the closed `ERROR_CODES` union (which cannot be extended at runtime); the envelope builder resolves a code's metadata from either source, and `makePluginError('<plugin>.CODE', …)` builds the envelope. The mirror test stays core-only: it scans `packages/core/src`, where no plugin-code literals appear (plugin codes are registered at runtime, in plugin packages or test fixtures).

## Status Update (2026-06-04) — added `TYPE_NO_EFFECT`

Typing into a code editor (Monaco / EditContext, CodeMirror) routinely targets the editor's hidden host element, which modern editors ignore — the keystrokes are swallowed and the editor model is unchanged. Previously the transport reported success regardless, so an agent saw `ok` while nothing had been typed. Added one code to the registry:

- **`TYPE_NO_EFFECT`** — `http: 422`, `retryable: false`, hint: the target ignored the input (e.g. a code editor's hidden textarea); click the editor's content area, then type into the active element with no selector. Raised by `PlaywrightElectronTransport` after `fill` / `typeText` when an editable-content effect check (read the target's `value` || `textContent` before and after, with a short settle for asynchronous editors) shows the content neither changed nor already equals the typed text. `handleTargetFailure` attaches `next_actions` pointing at the click-then-type-active recovery, and the new `electron_type_into_editor` tool performs that recovery directly. Not retryable: the same selector will keep being ignored, so a blind retry is wasted; the fix is a different target. The check errs toward not throwing (empty text, or an unreadable signature, skips it) to avoid false rejections of typing that actually worked. The mirror test registers the code transitively — it is referenced as `code: 'TYPE_NO_EFFECT'` in `transports/playwright-electron.ts`.

## Status Update (2026-06-10) — added `CDP_TIMEOUT`; mirror test upgraded to a TypeScript AST scan

The CDP transport implementation (ADR-003 Status Update of the same date) introduces a bounded per-method protocol call. Added one code to the registry:

- **`CDP_TIMEOUT`** — `http: 408`, `retryable: true`, hint: the CDP method did not respond within its timeout; the target may be busy or hung. Returned by the CDP connection pool when a method call's response frame does not arrive within the per-method budget (distinct from `CDP_DISCONNECTED`, which means the socket itself is gone), and by the connect path when the WebSocket handshake exceeds its budget. Retryable because a busy target can answer a later attempt. The graceful-stop path branches on it: a `Browser.close` that times out (rather than disconnecting) is what triggers SIGKILL escalation.

Separately, the mirror test crossed the upgrade threshold the Alternatives table anticipated: with the lifecycle, interaction, wait, and plugin tool families all referencing codes, the regex v1 was replaced by a TypeScript AST traversal (`ts.createSourceFile` + a syntax walk; no type checker). Comments and prose are now invisible to the scan (no false positives from docstrings), `new StagewrightError('X', …)` / `makeError('X', …)` first arguments are covered alongside `code: 'X'` property assignments, and — superseding the 2026-06-02 note that the mirror stayed core-only — `packages/plugin-*` sources are scanned too: every `makePluginError('<ns>.<KEY>', …)` literal must name a KEY declared in that package's `errorCodes` manifest. `typescript` was already a devDependency, so the upgrade adds no install weight.

## Status Update (2026-06-15) — added `EVAL_BLOCKED_CONSTRUCT`

ADR-014's structural eval inspection adds a second eval preflight failure distinct from the
substring keyword block. Added one code to the registry:

- **`EVAL_BLOCKED_CONSTRUCT`** — `http: 400`, `retryable: false`, hint: remove the
  blocked construct (e.g. `process.exit`, `require`, the `Function` constructor, or dynamic
  `import`) and prefer a granular non-eval tool when possible. Returned by
  `validateEvalContent` when the AST guard recognises a dangerous construct that may not appear as
  a raw substring, such as `process['exit']`, `globalThis['Function']`, or the
  `.constructor.constructor` escape. Its `details` carry `{ construct, code_hash }`, matching the
  eval audit hash without logging the payload.

## Status Update (2026-07-27) — added `FUSES_BLOCK_LAUNCH`

Playwright establishes Electron main-process control by passing `--inspect=0` on every launch. A
packaged Electron binary can permanently disable that channel with the
`EnableNodeCliInspectArguments` fuse; attempting the launch then yields transport-level symptoms
instead of an actionable app error. Added one code to the registry:

- **`FUSES_BLOCK_LAUNCH`** — `http: 409`, `retryable: false`, hint: use executable-only packaged
  CDP launch, attach to a running app over CDP, or use a development build whose Node CLI inspect
  fuse is enabled. `electron_launch` performs a read-only, cached fuse inspection before a
  `main`-based Playwright launch with an explicit/project executable and returns this code only when
  the blocking fuse state is positively identified. The response includes the relevant bounded fuse
  states and recovery `next_actions`; unreadable, unsupported, or unknown fuse wires do not block
  launch.

## Status Update (2026-07-27) — added `LAUNCH_FAILED`

The owned packaged-CDP path can fail while reserving its loopback endpoint, spawning the executable,
or observing a process exit before Chromium exposes a driveable page. Those are startup failures,
not target-readiness timeouts or internal Stagewright defects:

- **`LAUNCH_FAILED`** — `http: 500`, `retryable: false`, hint: inspect the executable path, startup
  configuration, and logs. It carries only bounded path/process facts (`executable_path`,
  `exit_code`, or `signal` when available), never unbounded application stderr. A process that stays
  alive but never exposes a page remains the retryable `LAUNCH_TIMEOUT`.

## Status Update (2026-10-03) — added `OPERATION_CANCELLED`

ADR-011 now propagates client cancellation to tool handlers and lifecycle cleanup. Direct dispatch
callers and observers receive `OPERATION_CANCELLED` (`http: 499`, `retryable: false`); the MCP SDK
owns response suppression for cancelled protocol requests. The hint asks callers to inspect app
state before explicitly starting another operation, since already-dispatched JavaScript may finish.
Client-provided cancellation reasons are not exposed. The dispatch timeout keeps `OPERATION_TIMEOUT`.

## Status Update (2026-10-15) — `CDP_DISCONNECTED` split; added `SESSION_DISCONNECTED`

`CDP_DISCONNECTED` was registered `retryable: true`, but nothing reconnected a dropped session, so a
retry could never succeed. Attached CDP sessions now reconnect on their next app-touching call
(ADR-003), which makes the retryable code truthful, and drops that cannot recover get their own code:

- **`CDP_DISCONNECTED`** — unchanged shape (`http: 503`, `retryable: true`); the hint now says an
  attached session reconnects on the next call. Returned when a connect-time probe or handshake
  fails, when a call was in flight as the socket dropped, and when an attached session's bounded
  reconnect fails (`details.attempts`). The endpoint may come back, so a later retry can succeed.
- **`SESSION_DISCONNECTED`** — `http: 410`, `retryable: false`, hint: call `electron_stop`, then
  `electron_launch` again. Returned by a launched session (Playwright, or packaged CDP that owns
  its process) once the app has exited or dropped its connection. The session is not reconnected,
  because the process it owned is gone. Buffered console, dialog, and network reads keep working.

## Status Update (2026-10-15) — added `RENDERER_BUSY`

Accessibility walks and `ref`-targeted operations take a per-surface ref lock (see ADR-022), and a
walk keeps that lock until its reconcile and retag finish, even after its request was cancelled. A
renderer that never answers the walk would otherwise leave every queued caller waiting until the
generic dispatch backstop. Added one code to the registry:

- **`RENDERER_BUSY`** — `http: 503`, `retryable: true`, hint: the renderer is busy with a previous
  walk; retry shortly and take a fresh snapshot once it settles. Once one holder keeps the lock
  longer than the budget (60 seconds, matching the maximum wait), queued callers and new callers on
  that surface fail with this code and `details.budget_ms`. The holder is never released early, so
  its late reconcile still keeps the refs consistent.

## Status Update (2026-10-15) — added `POINTER_NOT_DELIVERED`

The CDP transport sends pointer input to the window target, and the browser routes it into an
out-of-process frame using frame positions it updates asynchronously. Right after a layout change,
such as the scroll `scrollIntoView` propagates to parent frames, a move or press can land in the
parent frame while the call still reports success. Pointer actions on out-of-process frames now
confirm delivery with an in-frame probe: the move is retried once per rendered frame until it
reaches the element, and the press must land on it. Added one code to the registry:

- **`POINTER_NOT_DELIVERED`** — `http: 409`, `retryable: true`, hint: take a fresh snapshot and
  retry, or pass `force` to skip the delivery check. Raised by `click`, `hover`, and the source side
  of `dragTo` when the probe saw the pointer land elsewhere (`details.selector`,
  `details.surface_id`, `details.attempts`). A probe that disappears because the frame navigated
  cannot be checked and never fails the action.

**Extended 2026-12-25: covered targets on every surface.** Synchronous hit testing rules out late
routing, but not another element on top: a click on a button under a modal backdrop reached the
backdrop and still reported success. Unless `force` is set, `click`, `setChecked`, `hover` and the
source side of `dragTo` now need the element to receive the pointer at its click point, on root
surfaces and in frames alike. The rule is Playwright's (a descendant or the enclosing button or link
counts) plus an associated label. A covered element, or one whose click point is outside the
viewport, is retried for up to `timeoutMs`; a hidden or disabled one still fails at once.
`details.covered_by` describes the element on top by tag, id, up to two classes and role, never by
its text, value or label. A click point that stays outside the viewport is `ELEMENT_NOT_VISIBLE`.

- Before anything is checked, two reads of the click point, taken in different rendered frames at
  least 32 ms apart, must agree. A dialog or an iframe that slides in is pressed where it stops. A
  read that had to scroll to the target again does not count as agreeing: centred again, a target
  that the layout moved is at the same point as before. The wait is bounded by one second or half of
  `timeoutMs`, whichever is shorter; a target that never stops is then pressed where it is.
- What the press landed on is recorded in the frame and read afterwards. A press that is known to
  have missed fails with `POINTER_UNCONFIRMED` (below), never with a retryable code. A page can hide
  its events from every listener, so the browser's own count of mouse presses is asked too. Nothing
  seen in a frame by either is a failure; nothing seen in a window's own document is not, and neither
  is a frame that no longer answers, because the click may have closed it.
- A press that arrives at something else is also stopped in the page: the default action and the
  listeners of the element that got it do not run, nor do those of the release and the click that
  follow. Only a `window` capture listener added before the action still sees it. This covers the
  document of the target, not a cover in the document around a frame. The second press of a double
  click is judged on its own, so a first click that puts something else at that point is reported.
- The check after the move runs in the page as soon as the move arrives, and the press follows about
  half a millisecond later than it would without a check. A layer that the page opens over the target
  within a few milliseconds of the hover can get the press in that time: `elsewhere`, not `ok`.
- An action stays on the element it found first. While that element is in the page it is the target,
  whatever its text, attributes or neighbours become: hovering and clicking change those all the time.
  A list that loses a row moves the next one under the pointer, and a selector or a position then
  matches the neighbour, so an element that is gone is `SELECTOR_NO_MATCH` before the press. Two
  cases need more than that:
  - The page draws the element again. The new one is the target when it takes the same place among
    its siblings, no sibling of its kind was added or removed, and it still has every word it had, in
    the same order, or the same `id`. A hover or a selection adds a button or a mark to a row; another
    row lacks words. For an icon without a name, the attributes that draw it count as its words. A
    selector must still match the new element; a snapshot ref is lost with the old one. When only the
    icon in a button was swapped, the button is the target.
  - The page reuses the element for another row. This is `SELECTOR_NO_MATCH` when the number of rows
    changed and the element now reads as the row next to it did. When the action's own scroll made a
    list hand its rows to other elements, the action follows the row to the element now in its place.
    An element that kept its `id`, or whose row did not change at all, was not handed over: the layout
    moved it, and it stays the target. A row that is gone from a list that is now shorter or longer is
    `SELECTOR_NO_MATCH`.

  What looks the same in all of this cannot be told apart: a row that the page swaps
  for an equal one, or an element that it reuses for another row while the number of rows, or the `id`
  of the element, stays the same.

- Some lists ignore the pointer while they scroll, so their container would get the click. After its
  own scroll, an action waits up to 300 ms for the list to take the pointer again.
- Code editors, comboboxes and styled checkboxes hide their real field or draw over it. A hit on the
  small widget around such a field counts, unless it is on a link, button, other field, dialog or
  fixed element inside that widget.
- In a frame, `:hover` tells where the browser put the pointer. An out-of-process frame keeps a stale
  `:hover` after the pointer leaves, so there a new move event is required as well. When a nested
  frame is at the click point its own window gets the events, so the documents around the frame are
  asked for what is on top of it instead.
- `setChecked` reads the state again right before the press and does not press when it already matches.
  When the widget drawn over a box takes the click, the box can change a moment later, so its state
  is awaited for up to `timeoutMs`, and for 250 ms at least, before `incomplete`. An app that puts
  another box in its place did react.
- The drop side of `dragTo` stays unchecked: a drag preview or a drag shield is often on top of it.
- Text that is `pointer-events: none` leaves its clicks to the container, and pressing that container
  is accepted, unlike in Playwright: scripts rely on it for a label inside a tab or a row. Other parts
  of that container count only when it is one line high (under 80 px). A control
  that is itself `pointer-events: none` is refused, because its container gets the click instead.
- Refused from now on, as in Playwright: an element whose own `clip-path` hides its centre, and a
  checkbox whose label has a link or button at the click point.
- Still stricter than Playwright: a `display: contents` element is `ELEMENT_NOT_VISIBLE`, hidden or
  disabled elements are not awaited, and a small target in a frame scaled by CSS `transform` or
  `zoom` is refused, because the frame offset does not account for the scale.
- Looser than Playwright: labels count in both directions, an element that never stops moving is
  pressed after the bound, and the pointer moves onto a cover at first, so a tooltip that closes when
  its trigger is left does not block.

Launched (Playwright) sessions keep reporting a covered element as `ELEMENT_NOT_VISIBLE`.

**Added the same day: `POINTER_UNCONFIRMED`** — `http: 409`, `retryable: false`, hint: look at the
page before repeating the action. A retryable error after a press would make an agent press twice,
and `ok` would hide a click that went elsewhere. `click`, `setChecked` and `dragTo` raise it only
once the button was pressed. `details.outcome` is one of:

- `elsewhere`: another element got the press; `details.received_by` describes it like `covered_by`.
- `unseen`: the frame saw no press.
- `incomplete`: the page did not confirm the press or the release, or a later step failed.
  `details.cause` keeps the original code, for example a hidden drop target.

The release is always sent once the press was. A lost answer to the last release alone still counts
as a click, because closing the window is what many buttons do; `setChecked` reports it instead,
because it cannot tell the state of the box.

## Status Update (2026-10-15) — added `ELECTRON_RUNTIME_MISSING`

A `main`-based launch without `executablePath` lets Playwright load the `electron` package. From
Electron 42 that package has no install script: its entry downloads the binary on first load and
prints progress to stdout, which on the stdio transport corrupts the MCP stream and stalls the call
for a ~100 MB download. The Playwright loader now checks Electron's metadata first, using the
package's own "already installed" test without evaluating it, and refuses the launch instead of
downloading mid-session. Added one code to the registry:

- **`ELECTRON_RUNTIME_MISSING`** — `http: 424`, `retryable: false`, hint: run `install-electron`
  with the same `npx --package` list as the server, or pass `executablePath`. `details.reason` is
  `binary_missing` or `package_missing`, with `details.electron_version` when the package resolved.
  The `Cannot find module 'electron'` case, previously `TRANSPORT_UNSUPPORTED`, now uses this code
  too, since the remedy is the same. `doctor`'s `electron` check runs the same test, so it passes
  only when a launch would not download.

## Status Update (2026-10-22) — added `RENDERER_NAVIGATED`

An eval that reloads or navigates the renderer (`location.reload()`, a locale or theme switch that
reloads) loses its execution context before the result comes back. Playwright reports "Execution
context was destroyed" and CDP "Inspected target navigated or closed", and both surfaced as
`EVAL_RUNTIME_ERROR`, although the navigation happened and was usually the intent. Added one code to
the registry:

- **`RENDERER_NAVIGATED`** — `http: 409`, `retryable: true`, hint: the renderer navigated or
  reloaded during the call and its result was lost; wait for the new page before the next call.
  `classifyEvalError` matches the transport's own message prefix (`page.evaluate: Execution
  context was destroyed`, `CDP Runtime.evaluate failed: Inspected target navigated or closed`), so
  an error the evaluated code throws with the same words stays `EVAL_RUNTIME_ERROR`. The eval tools
  attach `next_actions` pointing at `electron_wait_for_selector`.

That suggestion first failed on a real app: called while the reload was still loading, the wait's
own renderer poll lost its context and returned `INTERNAL_ERROR`. The wait and expect tools now
start a selector poll again on the new page, within the same budget, when the renderer navigates
under it. A ref-targeted wait cannot follow its ref across a navigation and returns
`RENDERER_NAVIGATED` with `next_actions` pointing at `electron_snapshot`.

## Status Update (2026-10-22) — `RENDERER_NAVIGATED` for every renderer tool

The first slice covered eval and the wait and expect tools. Every other renderer tool still turned
the same transport message into `INTERNAL_ERROR`: on a real app, `electron_snapshot`,
`electron_find`, `electron_get_text` and `electron_exists` called during a reload returned
`page.evaluate: Execution context was destroyed`, and `electron_screenshot` on CDP returned
`Page.captureScreenshot failed: Not attached to an active page`. The mapping now lives in the two
places errors become envelopes: `Dispatcher#mapThrown` for tools that throw, and
`classifyTargetError` for tools that handle their own failure. Both add `next_actions` pointing at
`electron_snapshot`, since refs from before the navigation are gone. Only an error that would
otherwise be `INTERNAL_ERROR` is remapped, so an already classified code (for example
`SURFACE_CLOSED`) keeps its meaning. The detector accepts any Playwright API prefix
(`locator.click:`, `frame.evaluate:`) and any failed CDP method, with the same guard against a
thrown look-alike.

## Status Update (2026-10-22) — added `NO_FOCUSED_EDITABLE`

`electron_keyboard_type` once reported 19 characters typed while none reached a command palette
input that took focus a moment after its button was clicked; the keys went to the button. The
keyboard tools (`electron_keyboard_type`, `electron_key`, `electron_press_sequence`) now return
`focused: { role, name, editable } | null`, describing the target when one is given and the
focused element otherwise, can wait for an editable element to take focus (`waitForFocusMs`), and
can refuse to send keys that would be lost. Added one code to the registry:

- **`NO_FOCUSED_EDITABLE`** — `http: 409`, `retryable: true`, hint: pass the input as ref or
  selector, click it first, or raise `waitForFocusMs` when focus arrives late. Returned only when
  the caller set `requireEditable` and the keys would go to a non-editable element or to nothing;
  `details.focused` says which. No keys are sent. Retryable because focus can still arrive. A
  missing target is left to the transport, which reports `SELECTOR_NO_MATCH` with `similar_refs`.

`handleTargetFailure` now also carries the thrown error's `details` into the envelope (dropped if
they cannot be serialised), so codes raised with diagnostics keep them.

## Status Update (2026-11-28) — `LAUNCH_FAILED` covers all Electron startup crashes

Previously, non-timeout launch failures and pre-window exits on the Playwright transport (as well as
native-addon `NODE_MODULE_VERSION` mismatches and unmatched raw launch errors in
`diagnoseLaunchError`) fell through to `INTERNAL_ERROR`. Those are startup failures of the target
Electron app rather than internal Stagewright defects, so they now return `LAUNCH_FAILED`
(`http: 500`, `retryable: false`) across both Playwright and packaged-CDP transports, with an
ABI-specific recovery hint when `NODE_MODULE_VERSION` mismatch noise appears in startup output.

## Status Update (2026-11-29) — calibrated JSON token estimate and default `next_actions`

- **Calibrated `_meta.estimated_tokens`**: `estimateTokensForLength` now uses a `3.2` chars/token
  divisor (closer to compact JSON BPE density than the original prose `char/4`), and `makeSuccess` /
  `makeError` include the fixed `_meta` envelope overhead so reported token budgets track real wire
  tokenization within ~5–10% across benchmark scenarios.
- **Registry `defaultNextActions`**: `ErrorCodeDefinition` adds an optional `defaultNextActions`
  array for actionable error codes. `makeError` hydrates a defensive copy when callers omit
  `next_actions`, and `Dispatcher` filters out actions targeting tools hidden by the active
  `--tool-profile` or eval policy.

## Status Update (2026-12-14) — added `MAIN_THREAD_BUSY`

Electron 46 changes the Node inspector so JavaScript-evaluating protocol commands
(`Runtime.evaluate`, `Runtime.callFunctionOn`) wait for the main thread to become idle instead of
interrupting busy code. When the main process is stuck in synchronous JavaScript, `electron_eval_main`
and `electron_windows_list` over the injector transport hit the per-method timeout without explaining
why. Added one code to the registry:

- **`MAIN_THREAD_BUSY`** — `http: 503`, `retryable: true`, hint: the Electron main thread is blocked
  in synchronous JavaScript (see `details.stack`); wait for the blocking work to finish and retry, or
  inspect the stack to find the loop. Returned by `InjectorSession` only on the `CDP_TIMEOUT` error
  path after a bounded `Debugger.enable` / `Debugger.pause` probe captures a non-empty call stack
  (capped to the top frames in `details.stack`) and always resumes and disables the debugger in
  cleanup. If the probe fails, times out, or captures no frames, the original `CDP_TIMEOUT` error is
  preserved.

## Status Update (2026-12-14) — added `PROTOCOL_NOT_REGISTERED` and `EVAL_REQUIRED`

Deep-link delivery (`electron_open_url`) introduces two core error codes:

- **`PROTOCOL_NOT_REGISTERED`** — `http: 422`, `retryable: false`, hint: register the URL scheme
  with `app.setAsDefaultProtocolClient`, or pass `skipProtocolCheck: true` in unsigned dev builds
  or headless Linux/CI environments where OS protocol queries return `false`. Returned by
  `electron_open_url` in `event` mode when the scheme is not registered and `skipProtocolCheck` is
  not enabled.
- **`EVAL_REQUIRED`** — `http: 403`, `retryable: false`, hint: start the server with
  `--allow-eval` (or a target-scoped flag such as `--allow-eval=main`) to permit the operation.
  Returned by core tools that stay visible in safe mode when an eval-gated mode (such as
  `electron_open_url({ mode: "event" })`) is invoked without the required eval target enabled.

## Status Update (2026-12-21) — MCP SDK v2 server package

`@electron-stagewright/core` migrated from `@modelcontextprotocol/sdk` v1 to
`@modelcontextprotocol/server` v2 (`^2.6.0`). Zod remains a direct runtime dependency (`^4.x`),
consistent with `@modelcontextprotocol/server` v2's `zod@^4.2.0` requirement. The tool-result
error envelope and `ERROR_CODES` registry are unchanged. One protocol-level code changes: a
`resources/read` for a missing or expired artifact now throws v2's `ResourceNotFoundError`, which
the v2 wire codec encodes as `-32602` (`InvalidParams`) with `data.uri` instead of `-32002`, as
the 2026-07-28 MCP specification requires; clients should accept both codes.

## Status Update (2026-12-21) — added `SURFACE_NOT_ACTIVE`

`SURFACE_NOT_ACTIVE` (http 409, `retryable: false`, default next action `electron_surfaces_list()`)
is returned by Playwright and CDP renderer `evaluate` when the caller passes `expectedSurfaceId`
and a different surface is active, so nothing was evaluated. `details` carries `surfaceId` (the
expected one) and `activeSurfaceId`. The hint tells the agent to list surfaces and reselect the
intended one with `electron_switch_surface` before retrying. See the ADR-003 status update of the
same date.
