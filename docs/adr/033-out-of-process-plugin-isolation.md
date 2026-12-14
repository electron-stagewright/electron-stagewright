# ADR-033: Opt-in out-of-process plugin isolation

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

[ADR-004](./004-plugin-model.md) deliberately keeps first-party plugins in-process: trusted
plugins ship alongside `@electron-stagewright/core`, share its process memory, and need direct
access to `ToolContext`, `TransportSession`, `DispatchObserver`, and `DispatchGuard` hooks.

Third-party and community plugins — or plugins wrapping crash-prone parsers, native binaries, or
heavy analysis workloads — carry a different operational risk profile. Inside the server process,
an uncaught exception, runaway V8 allocation, or synchronous hang in a third-party plugin
terminates or wedges the entire MCP server and every active Electron session.

The repository already ships `@electron-stagewright/host-supervisor` ([ADR-032](./032-host-supervisor-library.md)),
which manages one stateful host off the main thread over `worker_threads` or Electron's
`utilityProcess` with a closed operation list, lazy start, per-call timeout and `AbortSignal`,
back-pressure (`maxPending`), drain on stop, and bounded restart policies.

## Decision

Provide an opt-in fault-isolation adapter in `@electron-stagewright/core` (`createIsolatedPlugin`,
`createIsolatedPluginHandlers`, and `ISOLATED_PLUGIN_OPERATIONS`) that wraps a supervisor-backed
host as a standard `StagewrightPlugin` while keeping first-party trusted plugins in-process by
default.

- **Zero-dependency structural bridge.** `@electron-stagewright/core` defines the closed RPC
  contract (`IsolatedPluginContract`) and structural host interface (`IsolatedPluginHost`) without
  adding `@electron-stagewright/host-supervisor` as a runtime dependency of core. Any
  `Host<IsolatedPluginContract>` created with `createHost` satisfies `IsolatedPluginHost` directly.
- **Closed five-operation contract.** All communication crosses five fixed-arity operations:
  `setup`, `callTool`, `onSessionEnding`, `onSessionEnd`, and `teardown`. Plugin configuration travels over the
  `setup` message (or `start.payload`) after core validates `configSchema` — never via `process.env`
  or `argv`.
- **Explicit lifecycle state machine and lazy per-server instantiation.** Each plugin instance
  transitions monotonically through `idle -> starting -> ready -> closing -> closed`:
  - Passing a host factory (`host: (config: unknown) => IsolatedPluginHost`) implements the API 1.1
    `createInstance()` hook and defers host creation until `setup()` runs, after manifest,
    `coreVersionRange`, and `configSchema` checks pass. Failed validation never spawns a worker or
    child process.
  - Forwarding validated `config` via `createHost({ start: { payload: () => config } })` and
    `createIsolatedPluginHandlers(impl, { initialConfig: payload })` runs `setup` idempotently on
    initial boot and automatically after supervisor crash-restarts without double-initializing.
  - Pre-created hosts are single-server only; calling `setup()` outside `idle` fails closed with
    `PLUGIN_HOST_FAILED`.
  - `onSessionEnding`, `onSessionEnd`, and `teardown` check `host.state === 'running'` before sending remote RPCs so
    none of them ever lazily spawns a stopped, crashed, or restarting host just to notify or tear it
    down.
- **Envelope and error-code containment.** Remote handlers never receive live `ToolContext` or
  `TransportSession` handles — only the tool name, Zod-validated arguments, and an `AbortSignal`.
  The core adapter validates every returned outcome and rebuilds canonical Stagewright envelopes
  (`makeSuccess`, `makePluginError`, `makeError`) with authoritative timing and `_meta`:
  - Recursive JSON sanitization strips `__proto__`, `constructor`, and `prototype` at every depth
    (plus top-level `ok`, `_meta`, `error` on `data`), rejects non-JSON structured-clone instances
    (`Map`, `Set`, `Date`, `RegExp`, typed arrays, `Error`), and bounds depth (32), node count
    (10,000), and serialized byte budget (1 MiB) to defend against Structured-Clone DAG
    amplification.
  - When a tool declares `outputSchema`, the adapter enforces `outputSchema.safeParse` at the
    boundary and fails closed to `PLUGIN_HOST_FAILED` on mismatch.
  - Remote error codes are restricted to the plugin's own declared `errorCodes` (namespaced or
    bare) plus a narrow generic allowlist (`BAD_ARGUMENT`, `NOT_IMPLEMENTED`, `OPERATION_TIMEOUT`,
    `OPERATION_CANCELLED`). Disallowed core codes or cross-plugin codes fail closed to
    `PLUGIN_HOST_FAILED`. Error strings and `next_actions` are length- and count-bounded.
  - Supervisor failures map cleanly to registered core codes: `HOST_CALL_TIMEOUT` to
    `OPERATION_TIMEOUT`, `HOST_CALL_ABORTED` / `HOST_ABORT_UNSETTLED` (and pre-aborted signals) to
    `OPERATION_CANCELLED`, and crashes, OOM exits, or protocol failures to `PLUGIN_HOST_FAILED`.
- **Idempotent bounded teardown.** `teardown()` transitions to `closing`, unsubscribes
  `onSessionEnding` and `onSessionEnd`, sends a best-effort bounded `teardown` RPC only when the host is running, and
  always closes the supervisor host in a `finally` block. If `teardown()` races an in-flight
  `setup()`, the newly started host is closed immediately without subscribing session lifecycle hooks.

## Alternatives considered

- **Make out-of-process isolation mandatory for all plugins.** Rejected: first-party plugins (`trace`,
  `network`, `storage`, `ipc`, `visual`, `a11y`) require direct access to `TransportSession`,
  `DispatchObserver`, and `DispatchGuard`. Proxying every Playwright/CDP method over IPC would add
  latency and complexity without security gain for first-party code.
- **Add `@electron-stagewright/host-supervisor` as a hard dependency of core.** Rejected: keeps
  core's published dependency footprint minimal while preserving full TypeScript structural
  compatibility with `host-supervisor` and allowing custom transports in tests or embedders.
- **Invent a second IPC supervisor inside core.** Rejected: duplicates drain, retirement wait,
  cancellation, and restart-policy logic already proven in [ADR-032](./032-host-supervisor-library.md).

## Consequences

- First-party plugins remain in-process with zero overhead.
- Operators loading third-party or crash-prone plugins can opt into `worker_threads` or
  `utilityProcess` fault isolation via `createIsolatedPlugin` and choose their own restart, memory,
  and timeout policies.
- **Fault isolation, not a full OS security sandbox.** A `worker_threads` host shares the Node
  process's filesystem, network, and `process.env`; native C++ crashes, off-heap `ArrayBuffer`/
  `Buffer` OOMs outside V8 `resourceLimits`, and `process.kill(process.pid)` still terminate the
  parent process. Choose `utilityProcess` (with `minimalEnvironment()`) when stronger OS-process
  isolation is required.
- Isolated plugins in this first contract are pure request/response tool providers with config
  setup and session-end notifications; direct `TransportSession`, `DispatchObserver`, and
  `DispatchGuard` access remains an in-process capability.
