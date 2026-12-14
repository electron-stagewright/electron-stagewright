---
name: capture-diagnostics
description: 'Gather bounded debugging evidence from an Electron session: fresh screenshots, filtered console logs, native dialog records, and optional network, trace, or packaged-build validation. Use when investigating failures or attaching evidence to a report.'
---

<!-- Generated from docs/guides/capture-diagnostics.md by packages/core/scripts/build-agent-resources.mjs. Do not edit manually. -->

# Capture Electron diagnostics

## Agent quick reference: capturing diagnostics

1. **Capture fresh screenshots.** Call `electron_screenshot` with a unique `path` (or `dir`, or
   server `--screenshot-dir`) and optional `ref` / `selector` / `fullPage` / window targeting.
   Check `same_as_previous`, `content_sha256`, `frame_waited`, and `overwrote` to confirm the
   capture reflects a new frame. When a host does not share the filesystem, read the returned
   `artifact.uri` via MCP `resources/read` before `expires_at`.
2. **Collect console warnings and errors.** Call `electron_console_logs` with
   `type: ["warning", "error"]`, optional `match` regex, `since` (epoch ms from a baseline capture
   plus 1), and `limit`. Inspect `overflowed` to see whether older entries rotated out of the ring
   buffer.
3. **Inspect or arm native dialogs.** `alert` / `confirm` / `prompt` / `beforeunload` dialogs are
   auto-dismissed by default so the renderer never freezes. Call `electron_dialog_handler` with no
   arming fields to inspect recorded dialogs, or arm `action` / `perType` / `promptText` with
   `oneShot: true` before triggering an expected dialog.
4. **Capture optional plugin telemetry when loaded.**
   - **Network (`--plugin network`):** wrap the action in `network_capture_start`,
     `network_captured`, and `network_capture_stop`.
   - **Session traces (`--plugin trace`):** wrap the flow in `trace_start` and `trace_stop`, check
     token spend with `trace_status`, render a standalone HTML report with `trace_view`, or turn a
     run into a regression spec with `trace_promote` and `trace_replay`.
   - **Packaged builds (`--plugin production`):** run `production_validate` (or
     `electron-stagewright production validate --app <path> --json`) to inspect signing,
     notarization, update feeds, and crash-reporter wiring.
5. **Protect sensitive data.** Screenshots, console logs, network captures, and traces record
   whatever the app exposed. Write artifacts only to operator-controlled directories and configure
   `redact` on trace/IPC plugins before capturing sensitive flows.
