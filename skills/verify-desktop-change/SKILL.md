---
name: verify-desktop-change
description: 'Run the recommended end-to-end Electron UI verification flow: launch a clean session, clear first-run screens, act, inspect snapshot diffs, assert with electron_expect_*, check console errors, capture screenshot evidence, and stop cleanly. Use after modifying desktop UI.'
---

<!-- Generated from docs/guides/verify-desktop-change.md by packages/core/scripts/build-agent-resources.mjs. Do not edit manually. -->

# Verify a desktop change

Default `--tool-profile essential` covers launch, snapshot, find, waits (`electron_wait_for_selector` / `electron_wait_for_state`), click, type, assertions, console logs, dialog handler, screenshot, and stop. For page reload (`electron_reload`), settings seeding (`storage_kv`), window resize, keyboard typing, file dialogs, or native menus, start the server with `--tool-profile testing --plugin storage --plugin native-ui` (and optional `--plugin trace` for `trace_start` / `trace_stop` / `trace_view`).

## The recipe at a glance

Every step is an ordinary tool call; stop or change course between any two.

1. `electron_launch { main, args: ["--user-data-dir=<new folder>"] }`, a throwaway profile.
2. `storage_kv { scope: "local", action: "set", key, value }` for flags, language and theme, then
   `electron_reload { waitForSelector }`.
3. `electron_dialog_handler { action: "dismiss" }`. First-run screens can open seconds after
   launch: `electron_wait_for_selector` on a selector specific to each one you expect, with
   `timeoutMs` above the app's delay; `electron_find` its button (read `hints` when it matches
   nothing); `electron_click`; then `electron_wait_for_selector` with `state: "hidden"`.
4. `native_file_dialog { action: "arm", responses }` before an import or export.
5. `electron_snapshot { format: "text" }` and `electron_console_logs { type: "error" }` as the
   baseline.
6. Act: `electron_click`, `electron_keyboard_type { text, requireEditable: true }`,
   `native_menu { action: "invoke", path }`, or `electron_set_window_size` (check `clamped`).
7. `electron_snapshot { format: "text", since: "last" }` to see what changed.
8. `electron_expect_*` on the result; `native_file_dialog { action: "events" }` for dialogs.
9. `electron_console_logs { type: "error", since }` with the newest baseline timestamp plus 1
   (omit `since` when the baseline had none).
10. `electron_expect_state { state: { visible: true } }` on the changed element, then
    `electron_screenshot { path }` with a path no other capture uses.
11. `electron_stop`.

Each step, with example calls and the traps the tools report, is under _Step by step_ in
[Verify a desktop change](https://electron-stagewright.github.io/electron-stagewright/guides/verify-desktop-change.html#step-by-step).
