# @electron-stagewright/plugin-clock

Deterministic virtual-time control for an Electron app under agent-driven testing (ADR-017, built on
the ADR-004 plugin contract). Install a fake clock over the renderer's `Date` / `setTimeout` /
`setInterval`, freeze it at a chosen instant, and advance it by an exact amount to fire the app's timers
on demand — so a "session expires in 30s" banner, a countdown, a debounce, or a midnight rollover can be
tested without waiting real wall-clock seconds.

Like the network plugin, the clock tools ride a dedicated **transport seam**, not main-process eval — so
they do **not** require `--allow-eval`. They run on the default **Playwright** launch transport (via
Playwright's `page.clock`); the CDP transport's clock control is a deferred follow-up.

## Load it

```sh
node packages/core/dist/cli.js --plugin @electron-stagewright/plugin-clock
```

Programmatically:

```js
import { createServer } from '@electron-stagewright/core'
import clockPlugin from '@electron-stagewright/plugin-clock'

const server = await createServer({ plugins: [clockPlugin] })
```

No configuration.

## Tools

The loader namespaces each tool under the plugin name `clock`:

- **`clock_control`** `{ action, time?, sessionId? }` — control the fake renderer clock:
  - `action: "install"` — install a fake clock, optionally starting at `time` (epoch ms or ISO-8601). **Required before any other clock operation.** Re-installing replaces the clock. Returns `{ installed, time? }`.
  - `action: "set_fixed"` — freeze the clock at `time` (required): `Date.now()` returns it and timers do **not** auto-fire. Returns `{ fixed }`.
  - `action: "set_system"` — set the clock to `time` (required) and let it keep running with wall-clock time. Returns `{ systemTime }`.
  - `action: "pause"` — fast-forward to `time` (required), firing timers due up to it, then hold frozen. Returns `{ pausedAt }`.
  - `action: "resume"` — resume the real clock so timers advance with real time again. Returns `{ resumed }`.
- **`clock_advance`** `{ ms, mode?, sessionId? }` — advance the fake clock by `ms`:
  - `mode: "fast_forward"` (default) — jump forward by `ms`, firing every timer due in that window in order, then stopping. Returns `{ advancedMs }`.
  - `mode: "run_for"` — tick forward by `ms`, firing timers at each interval as they come due (for tight timer loops that re-schedule). Returns `{ ranForMs }`.
- **`clock_status`** `{ sessionId? }` — report whether a clock is installed and its last mode/time.
  Returns `{ installed, mode?, time? }`.

Error codes: `clock.UNSUPPORTED` (the transport cannot control the clock), `clock.NOT_INSTALLED` (an
operation before `clock_control({ action: "install" })`). Invalid arguments (a negative `ms`, a
missing or unparseable `time`) are core `BAD_ARGUMENT`.

## Security

Clock control **modifies app behaviour** — it changes the time the app sees and fires its timers. It is
bounded by the transport's `canControlClock` capability and the fact that the operator chose to load the
plugin. It runs **no app JavaScript** (the fake clock is a transport-level timer override, not eval), so
the plugin is not `--allow-eval` gated. It is not a secret surface — there is nothing to redact.

## Scope and limitations

- **Renderer clock only, on the Playwright launch transport.** `page.clock` overrides the renderer's
  `Date` / `setTimeout` / `setInterval`; it does not control the main process's timers. CDP-transport
  clock control (over the Emulation domain) is the deferred broader path — and it cannot resume to the
  real clock, so it stays unwired until a CDP increment maps the supported subset.
- **Install first.** `clock_control({ action: "install" })` must precede the other operations
  (`clock.NOT_INSTALLED` otherwise), and a timer must be registered by the app **after** install for
  the fake clock to govern it.
- **Freezing vs firing.** `clock_control({ action: "set_fixed" })` freezes `Date.now()` but does not
  fire pending timers; `clock_advance` (`fast_forward` or `run_for`) fires them. This split is
  deliberate — freeze to inspect, advance to trigger.
- **Stagewright waits on real time.** While the clock is frozen, Stagewright's own waits, readiness
  checks and frame waits still run on real time, so their timeouts hold. `electron_eval_renderer` sees
  the clock the app sees. An editor that paints on timers or frames shows typed text only once the
  clock moves, so typing then returns `effect_verified: false`.
- **One clock per session.** Each running app session controls its clock independently, keyed by the
  unique session id. The install registry is process-global, like the other first-party plugins; run
  independent server lifecycles in separate Node processes. Requires a transport whose `canControlClock`
  capability is set (the default Playwright launch transport); others return `clock.UNSUPPORTED`.
