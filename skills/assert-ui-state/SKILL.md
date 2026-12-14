---
name: assert-ui-state
description: 'Verify Electron UI state with ref-first targeting, single-call electron_expect_* assertions, snapshot diffs, and structured error recovery. Use when checking rendered text, form values, visibility, counts, or URLs after UI actions.'
---

<!-- Generated from docs/guides/assert-ui-state.md by packages/core/scripts/build-agent-resources.mjs. Do not edit manually. -->

# Assert UI state in Electron

## Agent quick reference: asserting UI state

1. **Locate by ref, not brittle selectors.** Run `electron_snapshot { "format": "text" }` for a
   compact accessibility view (add `root: { "selector": "[role=dialog]" }` to scope to one panel),
   or `electron_find { "role": "button", "name_contains": "Save" }` to resolve a single `ref`.
2. **Synchronize before acting.** Use `electron_wait_for_selector` (`state: "visible"` for visible
   controls, `state: "attached"` for hidden code-editor textareas), `electron_wait_for_state` for
   composite predicates, or `electron_wait_for_event` for DOM events. Avoid fixed `electron_wait`
   pauses unless nothing observable signals readiness.
3. **Act through the ref.** Call `electron_click`, `electron_type`, or `electron_type_into_editor`
   (for Monaco/CodeMirror/EditContext editors), then inspect only the delta with
   `electron_snapshot { "format": "text", "since": "last" }`.
4. **Assert in one retrying round-trip.** Prefer server-side polling expectations over manual read
   loops:
   - `electron_expect_text` — text or named attribute (`equals`, `contains`, `regex`, `not_equals`,
     `not_contains`)
   - `electron_expect_value` — form control value
   - `electron_expect_count` — matching element count for a selector or role+name query
   - `electron_expect_state` — composite state (`visible`, `enabled`, `checked`, `focused`,
     `disabled`)
   - `electron_expect_url` — renderer URL (`contains` or `regex`)
   - Pass `timeoutMs: 0` for a one-shot check; otherwise keep `timeoutMs` bounded (default 5000 ms).
5. **Recover from structured errors.** On `EXPECTATION_FAILED`, compare `details.expected` and
   `details.actual` before retrying or reporting a regression. On `REF_NOT_FOUND`, check
   `similar_refs` or re-run `electron_find` (reading `hints` when empty; use `electron_get_text` or
   `electron_exists` if text is not an accessible name). When `renderer_reloaded: true`, take a
   fresh `electron_snapshot` before reusing any ref.
