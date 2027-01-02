/**
 * Explicit core-tool profiles. `essential` is the default profile, balancing
 * first-turn context cost with the primary launch/attach → observe → interact
 * → assert → evidence workflow. Eval tools compose independently with the
 * per-target authorization policy, and explicitly loaded plugins always register.
 *
 * @module
 */

import type { AnyToolDefinition } from './types.js'

/** The profile identifiers accepted by the public server API and CLI. */
export const TOOL_PROFILES = ['minimal', 'essential', 'testing', 'debug', 'full'] as const

/** One supported core tool-profile identifier. */
export type ToolProfile = (typeof TOOL_PROFILES)[number]

/** Default core-tool profile when callers omit `toolProfile` / `--tool-profile`. */
export const DEFAULT_TOOL_PROFILE: ToolProfile = 'essential'

/** Compact workflow surface (20 tools) for MCP hosts with strict tool or context caps. */
export const MINIMAL_CORE_TOOL_NAMES = [
  'electron_launch',
  'electron_attach',
  'electron_stop',
  'electron_detach',
  'electron_status',
  'electron_windows_list',
  'electron_switch_window',
  'electron_snapshot',
  'electron_find',
  'electron_click',
  'electron_type',
  'electron_key',
  'electron_scroll',
  'electron_navigate',
  'electron_reload',
  'electron_wait_for_selector',
  'electron_wait_for_state',
  'electron_screenshot',
  'electron_console_logs',
  'electron_dialog_handler',
] as const

/** The primary launch/attach → observe → interact → assert → evidence workflow (<12K BPE). */
export const ESSENTIAL_CORE_TOOL_NAMES = [
  ...MINIMAL_CORE_TOOL_NAMES,
  'electron_select_option',
  'electron_check',
  'electron_expect_text',
  'electron_expect_state',
  'electron_expect_value',
  'electron_expect_url',
  'electron_expect_count',
  'electron_get_text',
  'electron_get_value',
  'electron_get_state',
  'electron_exists',
  'electron_info',
] as const

/** The broad interaction/read/assertion surface for automated test suites. */
export const TESTING_CORE_TOOL_NAMES = [
  ...ESSENTIAL_CORE_TOOL_NAMES,
  'electron_set_window_size',
  'electron_open_url',
  'electron_surfaces_list',
  'electron_switch_surface',
  'electron_hover',
  'electron_drag',
  'electron_drop_file',
  'electron_keyboard_type',
  'electron_type_into_editor',
  'electron_set_files',
  'electron_get_attribute',
  'electron_get_bbox',
  'electron_get_computed_style',
  'electron_focused_element',
  'electron_elements_list',
  'electron_wait',
  'electron_wait_for_event',
] as const

/** The inspect/attach/diagnostic surface for understanding a running application. */
export const DEBUG_CORE_TOOL_NAMES = [
  ...ESSENTIAL_CORE_TOOL_NAMES,
  'electron_doctor',
  'electron_inject',
  'electron_set_window_size',
  'electron_open_url',
  'electron_surfaces_list',
  'electron_switch_surface',
  'electron_discover_running',
  'electron_get_attribute',
  'electron_get_bbox',
  'electron_get_computed_style',
  'electron_focused_element',
  'electron_elements_list',
  'electron_wait',
  'electron_wait_for_event',
] as const

const NAMED_PROFILE_TOOLS: Readonly<Record<Exclude<ToolProfile, 'full'>, readonly string[]>> = {
  minimal: MINIMAL_CORE_TOOL_NAMES,
  essential: ESSENTIAL_CORE_TOOL_NAMES,
  testing: TESTING_CORE_TOOL_NAMES,
  debug: DEBUG_CORE_TOOL_NAMES,
}

const ESSENTIAL_RANK = new Map<string, number>(
  ESSENTIAL_CORE_TOOL_NAMES.map((name, index) => [name, index]),
)

function mcpToolTier(name: string): number {
  if (ESSENTIAL_RANK.has(name)) return 0
  if (name.startsWith('electron_')) return 1
  return 2
}

/**
 * Priority-tiered ordering for MCP `tools/list`: essential workflow tools first
 * (starting with the `minimal` loop so host-side 25–30 tool caps keep the core
 * workflow intact), then extended `electron_*` tools in deterministic code-point
 * order, then plugin and custom tools in deterministic code-point order.
 */
export function compareMcpToolNames(a: string, b: string): number {
  const tierDiff = mcpToolTier(a) - mcpToolTier(b)
  if (tierDiff !== 0) return tierDiff
  if (ESSENTIAL_RANK.has(a)) {
    return (ESSENTIAL_RANK.get(a) ?? 0) - (ESSENTIAL_RANK.get(b) ?? 0)
  }
  return a < b ? -1 : a > b ? 1 : 0
}

/** Format {@link TOOL_PROFILES} for CLI help and usage errors from a single source of truth. */
export function formatToolProfileList(opts: { readonly markDefault?: boolean } = {}): string {
  const labels = TOOL_PROFILES.map((profile) =>
    opts.markDefault === true && profile === DEFAULT_TOOL_PROFILE
      ? `${profile} (default)`
      : profile,
  )
  if (labels.length <= 1) return labels.join('')
  return `${labels.slice(0, -1).join(', ')}, or ${labels[labels.length - 1]}`
}

/** Return true when a raw string is a supported {@link ToolProfile}. */
export function isToolProfile(value: string): value is ToolProfile {
  return (TOOL_PROFILES as readonly string[]).includes(value)
}

/**
 * Resolve a profile into concrete definitions. Eval-gated definitions intentionally remain in
 * every profile: the dispatcher continues to own their existing target-specific visibility gate.
 */
export function resolveCoreToolProfile(
  definitions: Iterable<AnyToolDefinition>,
  profile: ToolProfile = DEFAULT_TOOL_PROFILE,
): readonly AnyToolDefinition[] {
  if (!isToolProfile(profile)) {
    throw new Error(`Unknown core tool profile: ${String(profile)}`)
  }
  const all = [...definitions]
  const safe = all.filter((definition) => definition.requiresEvalFlag !== true)
  const selectedNames = selectedSafeNames(profile, safe)
  const selected = all.filter(
    (definition) => definition.requiresEvalFlag === true || selectedNames.has(definition.name),
  )
  return selected.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Map each core tool name in `definitions` to the ordered list of {@link TOOL_PROFILES} that
 * include it. Derived directly from {@link resolveCoreToolProfile} so generated docs and CLI stay
 * aligned on a single source of truth.
 */
export function coreToolProfileMembership(
  definitions: Iterable<AnyToolDefinition>,
): ReadonlyMap<string, readonly ToolProfile[]> {
  const all = [...definitions]
  const membership = new Map<string, ToolProfile[]>()
  for (const definition of all) {
    membership.set(definition.name, [])
  }
  for (const profile of TOOL_PROFILES) {
    for (const definition of resolveCoreToolProfile(all, profile)) {
      membership.get(definition.name)?.push(profile)
    }
  }
  return membership
}

/**
 * The first profile, in {@link TOOL_PROFILES} order, that keeps every safe core tool of `current`
 * and adds `wanted`. A restart replaces the core tool set, so a sideways swap would drop tools the
 * agent already uses. Eval-gated names never resolve here: no profile grants them.
 */
export function coveringToolProfile(
  definitions: Iterable<AnyToolDefinition>,
  current: ToolProfile,
  wanted: Iterable<string>,
): ToolProfile | undefined {
  const safe = [...definitions].filter((definition) => definition.requiresEvalFlag !== true)
  const required = [...selectedSafeNames(current, safe), ...wanted]
  return TOOL_PROFILES.find((candidate) => {
    const names = selectedSafeNames(candidate, safe)
    return required.every((name) => names.has(name))
  })
}

/**
 * Map each safe core tool excluded by `profile` to the {@link coveringToolProfile} that adds it.
 * The dispatcher uses this only to turn an otherwise opaque unknown-tool error into an actionable
 * restart hint; eval-gated tools remain governed by the more specific eval-policy hint.
 */
export function excludedCoreToolProfileHints(
  definitions: Iterable<AnyToolDefinition>,
  profile: ToolProfile,
): ReadonlyMap<string, ToolProfile> {
  const safe = [...definitions].filter((definition) => definition.requiresEvalFlag !== true)
  const selectedNames = selectedSafeNames(profile, safe)
  const hints = new Map<string, ToolProfile>()
  for (const definition of safe) {
    if (selectedNames.has(definition.name)) continue
    const covering = coveringToolProfile(safe, profile, [definition.name])
    if (covering !== undefined) hints.set(definition.name, covering)
  }
  return hints
}

function selectedSafeNames(
  profile: ToolProfile,
  safeDefinitions: readonly AnyToolDefinition[],
): ReadonlySet<string> {
  if (profile === 'full') return new Set(safeDefinitions.map((definition) => definition.name))

  const names = NAMED_PROFILE_TOOLS[profile]
  const available = new Set(safeDefinitions.map((definition) => definition.name))
  const missing = names.filter((name) => !available.has(name))
  if (missing.length > 0) {
    throw new Error(
      `Tool profile "${profile}" references missing core tool(s): ${missing.join(', ')}.`,
    )
  }
  return new Set(names)
}
