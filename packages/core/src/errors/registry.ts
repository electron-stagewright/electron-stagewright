/**
 * Central error code registry — every error response from any tool MUST reference a code
 * from this table.
 *
 * Registry shape constraints:
 * - Codes are SCREAMING_SNAKE_CASE — easy to grep, stable across versions.
 * - Every code carries `http` (forward-looking REST gateway), `retryable` (so agents can
 *   build automatic retry policy without parsing prose), and `hint` (consistent
 *   human-readable suggestion across every tool that surfaces the same error).
 * - The `errors-mirror.test.ts` walks `packages/core/src/**` and asserts every `code:`
 *   literal expression matches a key here. Adding a code without registering it fails CI.
 *
 * @module
 */

export interface ErrorCodeDefinition {
  /** HTTP-equivalent status — forward-looking for the eventual REST gateway. */
  readonly http: number
  /**
   * Whether an agent should retry the same call automatically.
   * Time-sensitive (timeouts, transport drops) → true.
   * State-sensitive (element disabled, missing ref) → false; the agent must change state first.
   */
  readonly retryable: boolean
  /** Default human-readable suggestion. Tools may override via the message argument of makeError. */
  readonly hint: string
  /** Optional default concrete recovery tool calls surfaced when the caller does not override `next_actions`. */
  readonly defaultNextActions?: readonly string[]
}

export const ERROR_CODES = {
  // Lifecycle
  NOT_RUNNING: {
    http: 409,
    retryable: false,
    hint: 'Call launch first.',
    defaultNextActions: [
      'electron_launch({ main: "<path-to-main.js>" })',
      'electron_discover_running()',
    ],
  },
  ALREADY_RUNNING: {
    http: 409,
    retryable: false,
    hint: 'Stop the active app before launching another one.',
    defaultNextActions: [
      'electron_status()',
      'electron_stop()',
      'electron_launch({ allowMultiple: true })',
    ],
  },
  LAUNCH_TIMEOUT: {
    http: 408,
    retryable: true,
    hint: 'No window appeared in time. The main process may be blocked before creating one: an unanswered OS prompt (such as Keychain access under credentialStore "system"), a startup dialog, or an await that never settles. Otherwise raise timeoutMs.',
    defaultNextActions: ['electron_doctor()'],
  },
  LAUNCH_FAILED: {
    http: 500,
    retryable: false,
    hint: 'The Electron app could not be started or exited before a driveable window became available; inspect its path, startup configuration, and logs.',
    defaultNextActions: ['electron_doctor()'],
  },
  ELECTRON_RUNTIME_MISSING: {
    http: 424,
    retryable: false,
    hint: 'The Electron runtime the server launches with is not installed. Run install-electron with the same npx --package list as the server, or pass executablePath.',
    defaultNextActions: ['electron_doctor()'],
  },
  FUSES_BLOCK_LAUNCH: {
    http: 409,
    retryable: false,
    hint: 'Launch the packaged executable without a main entry so Stagewright can use CDP, attach to a CDP-enabled running app, or use a development build whose Node CLI inspect fuse is enabled.',
    defaultNextActions: [
      'electron_launch({ executablePath: "<path-to-app>" })',
      'electron_discover_running()',
    ],
  },
  SINGLE_INSTANCE_LOCK: {
    http: 409,
    retryable: false,
    hint: 'Another instance of the app is running.',
    defaultNextActions: ['electron_discover_running()'],
  },
  PROTOCOL_NOT_REGISTERED: {
    http: 422,
    retryable: false,
    hint: 'The URL scheme is not registered by the running app (app.isDefaultProtocolClient returned false). Register it with app.setAsDefaultProtocolClient, or pass skipProtocolCheck: true in unsigned dev builds or headless Linux/CI environments.',
  },

  // Arguments
  BAD_ARGUMENT: {
    http: 400,
    retryable: false,
    hint: 'Check the input schema for this tool.',
  },
  HOST_PERMISSION_DENIED: {
    http: 403,
    retryable: false,
    hint: "Node --permission refused this. If details.missing_flags is set, the operator must restart the server with those flags; otherwise use a path inside the server's grants.",
  },
  FILE_NOT_FOUND: {
    http: 404,
    retryable: false,
    hint: 'Verify the path exists and is readable.',
  },
  ABSOLUTE_PATH_REQUIRED: {
    http: 400,
    retryable: false,
    hint: 'Use an absolute path.',
  },

  // Selectors / refs
  REF_NOT_FOUND: {
    http: 404,
    retryable: false,
    hint: 'Call snapshot first.',
    defaultNextActions: ['electron_snapshot({ format: "text" })'],
  },
  RENDERER_BUSY: {
    http: 503,
    retryable: true,
    hint: 'The renderer is busy with a previous walk that has not finished; retry shortly, and take a fresh snapshot once it settles.',
  },
  SURFACE_NOT_FOUND: {
    http: 404,
    retryable: false,
    hint: 'Call electron_surfaces_list and select one of the returned surface ids.',
    defaultNextActions: ['electron_surfaces_list()'],
  },
  SURFACE_CLOSED: {
    http: 409,
    retryable: false,
    hint: 'The selected renderer closed or detached; call electron_surfaces_list and select a live surface.',
    defaultNextActions: ['electron_surfaces_list()'],
  },
  SURFACE_NOT_ACTIVE: {
    http: 409,
    retryable: false,
    hint: 'The active surface changed before the operation ran; call electron_surfaces_list and select the intended surface with electron_switch_surface before retrying.',
    defaultNextActions: ['electron_surfaces_list()'],
  },
  SURFACE_UNSUPPORTED: {
    http: 501,
    retryable: false,
    hint: 'The selected surface cannot perform that renderer operation through this transport.',
  },
  SELECTOR_NO_MATCH: {
    http: 404,
    retryable: false,
    hint: 'Element is not in the DOM.',
    defaultNextActions: [
      'electron_snapshot({ format: "text" })',
      'electron_find({ interactive: true })',
    ],
  },
  ELEMENT_NOT_VISIBLE: {
    http: 409,
    retryable: true,
    hint: 'Wait for the element to become visible.',
    defaultNextActions: ['electron_wait_for_selector({ selector: "<target>", state: "visible" })'],
  },
  ELEMENT_DISABLED: {
    http: 409,
    retryable: false,
    hint: 'Element is disabled; address the disabled state via app-level interaction.',
  },
  POINTER_NOT_DELIVERED: {
    http: 409,
    retryable: true,
    hint: 'The pointer landed on another element or frame, so the action did not reach the target; take a fresh snapshot and retry, or pass force to skip the delivery check.',
    defaultNextActions: ['electron_snapshot({ format: "text" })'],
  },
  NO_FOCUSED_EDITABLE: {
    http: 409,
    retryable: true,
    hint: 'No editable element had focus, so typed keys would be lost. Pass the input as ref/selector, click it first, or raise waitForFocusMs if focus arrives late.',
    defaultNextActions: ['electron_focused_element()', 'electron_snapshot({ format: "text" })'],
  },
  TYPE_NO_EFFECT: {
    http: 422,
    retryable: false,
    hint: "Typing changed nothing — the target ignored the input (e.g. a code editor's hidden textarea). Use electron_type_into_editor on the editor's content area.",
    defaultNextActions: ['electron_type_into_editor({ selector: "<editor>", text: "<text>" })'],
  },

  // Waits
  WAIT_TIMEOUT: {
    http: 408,
    retryable: true,
    hint: 'The awaited condition did not hold within timeoutMs; raise timeoutMs or recheck the condition.',
  },

  // Assertions (expect_* / assert_pattern)
  EXPECTATION_FAILED: {
    http: 417,
    retryable: true,
    hint: 'The expectation did not hold; details carry expected vs actual. Re-check state or raise timeoutMs.',
  },

  // Transports
  TRANSPORT_UNSUPPORTED: {
    http: 501,
    retryable: false,
    hint: 'Active transport lacks this capability.',
  },
  CDP_DISCONNECTED: {
    http: 503,
    retryable: true,
    hint: 'The CDP endpoint is unreachable. An attached session reconnects on the next call, so retry once the app is reachable; otherwise attach again.',
    defaultNextActions: ['electron_status()', 'electron_discover_running()'],
  },
  SESSION_DISCONNECTED: {
    http: 410,
    retryable: false,
    hint: 'The app this session launched has exited or dropped its connection and cannot be recovered; call electron_stop, then electron_launch again.',
    defaultNextActions: ['electron_stop()', 'electron_launch({ main: "<path-to-main.js>" })'],
  },
  CDP_TIMEOUT: {
    http: 408,
    retryable: true,
    hint: 'The CDP method did not respond within its timeout; the target may be busy or hung.',
  },
  MAIN_THREAD_BUSY: {
    http: 503,
    retryable: true,
    hint: 'The Electron main thread is blocked in synchronous JavaScript (see details.stack); wait for the blocking work to finish and retry, or inspect the stack to find the loop.',
  },
  INJECT_FAILED: {
    http: 500,
    retryable: true,
    hint: 'Inspector handshake failed; retry with attach instead.',
    defaultNextActions: ['electron_discover_running()'],
  },

  // Plugins
  PLUGIN_LOAD_FAILED: {
    http: 500,
    retryable: false,
    hint: 'Plugin package could not be imported.',
  },
  PLUGIN_VERSION_MISMATCH: {
    http: 409,
    retryable: false,
    hint: 'Plugin requires a different core version.',
  },
  PLUGIN_MANIFEST_INVALID: {
    http: 500,
    retryable: false,
    hint: 'Plugin default export does not match the PluginManifest schema.',
  },
  PLUGIN_CONFIG_INVALID: {
    http: 400,
    retryable: false,
    hint: 'Plugin config did not match the plugin configSchema.',
  },
  PLUGIN_HOST_FAILED: {
    http: 503,
    retryable: true,
    hint: 'The isolated plugin host exited or returned an invalid response; inspect plugin logs or retry if a restart policy is configured.',
  },

  // Evaluation
  EVAL_REQUIRED: {
    http: 403,
    retryable: false,
    hint: 'Start the server with --allow-eval (or a target-scoped flag such as --allow-eval=main) to permit this operation.',
  },
  EVAL_SYNTAX_ERROR: {
    http: 400,
    retryable: false,
    hint: 'Check the JavaScript syntax of the eval body.',
  },
  EVAL_RUNTIME_ERROR: {
    http: 500,
    retryable: false,
    hint: 'The evaluated code threw.',
  },
  RENDERER_NAVIGATED: {
    http: 409,
    retryable: true,
    hint: 'The renderer navigated or reloaded during the call, so its result was lost; the navigation itself happened. Let the new page load (electron_wait_for_selector), then take a fresh snapshot before using refs.',
    defaultNextActions: [
      'electron_wait_for_selector({ selector: "<selector>" })',
      'electron_snapshot({ format: "text" })',
    ],
  },
  EVAL_TIMEOUT: {
    http: 408,
    retryable: true,
    hint: 'Evaluation exceeded the budget.',
  },
  EVAL_BLOCKED_KEYWORD: {
    http: 400,
    retryable: false,
    hint: 'Remove the blocked keyword, or use an explicit trusted-eval opt-in for this session.',
  },
  EVAL_BLOCKED_CONSTRUCT: {
    http: 400,
    retryable: false,
    hint: 'Remove the blocked construct (e.g. process.exit, require, the Function constructor, dynamic import); rewrite the flow using a granular tool where possible.',
  },

  // Dispatch backstop (ADR-011)
  OPERATION_CANCELLED: {
    http: 499,
    retryable: false,
    hint: 'The caller cancelled this request. Inspect app state before explicitly starting another operation; already-dispatched JavaScript may still finish.',
  },
  OPERATION_TIMEOUT: {
    http: 408,
    retryable: true,
    hint: 'The operation exceeded the dispatch timeout budget (the app may be hung); retry, or raise the operation timeout (--operation-timeout-ms).',
    defaultNextActions: ['electron_status()'],
  },

  // Window video recording
  RECORDING_ALREADY_ACTIVE: {
    http: 409,
    retryable: false,
    hint: 'A video recording is already active on this window; stop it with electron_record_stop before starting another.',
    defaultNextActions: ['electron_record_stop()'],
  },
  RECORDING_NOT_ACTIVE: {
    http: 409,
    retryable: false,
    hint: 'No matching video recording is active or awaiting retrieval; start one with electron_record_start first.',
    defaultNextActions: ['electron_record_start()'],
  },

  // Catch-all
  NOT_IMPLEMENTED: {
    http: 501,
    retryable: false,
    hint: 'This transport or plugin does not implement the tool yet.',
  },
  INTERNAL_ERROR: {
    http: 500,
    retryable: false,
    hint: 'Bug in Electron Stagewright — please file an issue.',
  },
} as const satisfies Record<string, ErrorCodeDefinition>

/** Discriminated union of every registered error code. */
export type ErrorCode = keyof typeof ERROR_CODES

/** Compile-time exhaustiveness guard for switch statements over ErrorCode. */
export function assertNever(value: never): never {
  throw new Error(`Unhandled ErrorCode at runtime: ${JSON.stringify(value)}`)
}

/** Returns true when the given string is a registered CORE error code. */
export function isErrorCode(value: string): value is ErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODES, value)
}

/**
 * Runtime registry of plugin-contributed error codes, keyed by the full
 * `<namespace>.CODE` string (e.g. `production.NOTARIZATION_FAILED`).
 *
 * Core codes live in the closed compile-time {@link ERROR_CODES} union; plugin codes
 * cannot extend that union (it is `keyof typeof ERROR_CODES`), so they live here in a
 * parallel runtime map. Registrations are reference-counted because the map is
 * process-global while tests or embedders can create more than one server with the same
 * plugin loaded. The error-envelope builder resolves a code's metadata from either
 * source. See ADR-004 (Plugin model) and ADR-006 (Error code registry).
 */
interface PluginErrorCodeRegistration {
  readonly definition: ErrorCodeDefinition
  count: number
}

const pluginErrorCodes = new Map<string, PluginErrorCodeRegistration>()

/**
 * A plugin error-code KEY (the un-namespaced part) must be SCREAMING_SNAKE_CASE:
 * uppercase-alnum words joined by single underscores, no leading/trailing/double `_`.
 */
const PLUGIN_ERROR_CODE_KEY = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/

/**
 * Resolve an error code's definition from the core registry first, then the plugin
 * registry. Returns `undefined` for an unknown code. This is the single lookup the
 * envelope builder uses so core and plugin codes share one resolution path.
 */
export function lookupErrorCodeDefinition(code: string): ErrorCodeDefinition | undefined {
  if (Object.prototype.hasOwnProperty.call(ERROR_CODES, code)) {
    return (ERROR_CODES as Record<string, ErrorCodeDefinition>)[code]
  }
  return pluginErrorCodes.get(code)?.definition
}

/** True when `code` is a registered code — core OR plugin. */
export function isKnownErrorCode(code: string): boolean {
  return lookupErrorCodeDefinition(code) !== undefined
}

/**
 * Register a plugin's error codes under its namespace. Each entry's key is namespaced
 * to `<namespace>.<key>` and stored in the runtime plugin registry. Throws on a
 * malformed key or a conflicting already-registered code (core or plugin) so a
 * misconfigured plugin fails closed at load time rather than shadowing a code silently.
 * Registration is atomic: validation and collision checks finish before the registry is
 * mutated, so a later invalid key cannot leak earlier keys.
 *
 * @returns the full namespaced codes registered (e.g. `['production.NOTARIZATION_FAILED']`).
 */
export function registerPluginErrorCodes(
  namespace: string,
  codes: Readonly<Record<string, ErrorCodeDefinition>>,
): readonly string[] {
  const entries: Array<readonly [string, ErrorCodeDefinition]> = []
  for (const [key, definition] of Object.entries(codes)) {
    if (!PLUGIN_ERROR_CODE_KEY.test(key)) {
      throw new Error(`Plugin "${namespace}" error code "${key}" must be SCREAMING_SNAKE_CASE.`)
    }
    const full = `${namespace}.${key}`
    const existing = pluginErrorCodes.get(full)
    if (existing !== undefined && !samePluginErrorCodeDefinition(existing.definition, definition)) {
      throw new Error(`Duplicate error code registration for "${full}".`)
    }
    entries.push([full, definition])
  }

  for (const [full, definition] of entries) {
    const existing = pluginErrorCodes.get(full)
    if (existing === undefined) {
      pluginErrorCodes.set(full, { definition, count: 1 })
    } else {
      existing.count += 1
    }
  }
  return entries.map(([full]) => full)
}

/**
 * Remove a specific set of namespaced plugin codes (the value returned by
 * {@link registerPluginErrorCodes}). Used by a plugin's teardown so it removes exactly
 * the codes it registered, leaving any other server's codes in the process-global
 * registry intact. Unknown codes are ignored. Idempotent.
 */
export function unregisterPluginErrorCodes(codes: Iterable<string>): void {
  for (const code of codes) {
    const existing = pluginErrorCodes.get(code)
    if (existing === undefined) continue
    existing.count -= 1
    if (existing.count <= 0) pluginErrorCodes.delete(code)
  }
}

/**
 * Remove ALL registered plugin error codes. Coarse reset for test isolation; production
 * teardown uses {@link unregisterPluginErrorCodes} to scope removal to one plugin set.
 * Idempotent.
 */
export function clearPluginErrorCodes(): void {
  pluginErrorCodes.clear()
}

function samePluginErrorCodeDefinition(
  left: ErrorCodeDefinition,
  right: ErrorCodeDefinition,
): boolean {
  return left.http === right.http && left.retryable === right.retryable && left.hint === right.hint
}

/** Typed error class — carry a registered code plus optional structured details. */
export class StagewrightError extends Error {
  public override readonly name = 'StagewrightError'
  public readonly code: ErrorCode
  public readonly details?: Record<string, unknown>
  /** Overrides the registry hint for this concrete failure. */
  public readonly hint?: string
  /** Overrides default recovery actions for this concrete failure. */
  public readonly nextActions?: readonly string[]

  constructor(
    code: ErrorCode,
    message?: string,
    details?: Record<string, unknown>,
    hint?: string,
    nextActions?: readonly string[],
  ) {
    super(message ?? ERROR_CODES[code].hint)
    this.code = code
    if (details !== undefined) {
      this.details = details
    }
    if (hint !== undefined) {
      this.hint = hint
    }
    if (nextActions !== undefined) {
      this.nextActions = nextActions
    }
  }
}
