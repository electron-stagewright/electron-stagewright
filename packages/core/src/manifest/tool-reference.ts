/**
 * Deterministic Markdown tool-reference renderers for core (`TOOL-REFERENCE.md`) and first-party
 * plugins (`docs/reference/plugin-tool-reference.md`). Pure projections of live dispatcher
 * manifests with no volatile versions or timestamps, escaping pipes in table cells only.
 *
 * @module
 */

import type { PluginRequirements } from '../plugins/types.js'
import type { ToolManifestEntry } from '../server/dispatcher.js'
import { DEFAULT_TOOL_PROFILE, type ToolProfile } from '../tools/profiles.js'

/** Optional metadata enrichments for {@link renderToolReference}. */
export interface RenderToolReferenceOptions {
  /** Core `--tool-profile` membership per tool name (in canonical profile order). */
  readonly profilesByTool?: ReadonlyMap<string, readonly ToolProfile[]>
  /** Relative link from `TOOL-REFERENCE.md` to the companion plugin tool reference. */
  readonly pluginReferencePath?: string
}

/** One first-party plugin's catalog metadata and registered tool manifests. */
export interface PluginToolCatalogEntry {
  /** Workspace directory basename under `packages/` (e.g. `plugin-a11y`). */
  readonly dirName: string
  /** Publishable npm package name (e.g. `@electron-stagewright/plugin-a11y`). */
  readonly packageName: string
  /** Plugin namespace registered by the loader (e.g. `a11y`). */
  readonly namespace: string
  /** Short package description from `package.json`. */
  readonly description?: string
  /** First-party `--plugin <alias>` short names from `FIRST_PARTY_PLUGIN_PACKAGES`. */
  readonly cliAliases?: readonly string[]
  /** Relative link from the plugin reference file to the plugin's tracked README. */
  readonly readmePath?: string
  /** Declared eval/transport requirements from `plugin.introspection.requirements`. */
  readonly requirements?: PluginRequirements
  /** Namespaced error codes registered by the plugin (e.g. `a11y.AXE_FAILED`). */
  readonly errorCodes?: readonly string[]
  /** Registered namespaced tools contributed by the plugin. */
  readonly tools: readonly ToolManifestEntry[]
}

/** Optional cross-links and introspection section for {@link renderPluginToolReference}. */
export interface RenderPluginToolReferenceOptions {
  /** Relative link back to the core tool reference (default `../../TOOL-REFERENCE.md`). */
  readonly coreReferencePath?: string
  /** Relative link to the plugins how-to guide (default `../guides/plugins.md`). */
  readonly pluginsGuidePath?: string
  /** Live manifest entry for `electron_plugins`, rendered under `## Plugin introspection`. */
  readonly introspectionTool?: ToolManifestEntry
}

/** Deterministic locale-independent ASCII code-point comparator. */
function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Escape a value for a Markdown table cell: collapse newlines and escape the column separator. */
function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

/**
 * Escape raw HTML-like angle-bracket placeholders (e.g. `<metric>`) outside inline backtick code
 * spans so Markdown renderers emit literal placeholder text instead of raw HTML elements.
 */
function escapeAngleBracketsOutsideCode(value: string): string {
  return value
    .split(/(`+[^`]*`+)/g)
    .map((segment, index) =>
      index % 2 === 1 ? segment : segment.replace(/<(\/?[a-zA-Z][^<>]*)>/g, '&lt;$1&gt;'),
    )
    .join('')
}

/**
 * Derive a short, human-readable type label for one JSON Schema property (the rendered shape of a
 * Zod field). Falls back progressively: a named `type`, an `enum` union, an `anyOf`/`oneOf` union,
 * a `$ref` (nested object), else `any`.
 */
function jsonSchemaType(prop: Record<string, unknown>): string {
  const type = prop['type']
  if (typeof type === 'string') {
    if (type === 'array') {
      const items = prop['items']
      if (items !== null && typeof items === 'object') {
        const itemType = (items as Record<string, unknown>)['type']
        if (typeof itemType === 'string') return `${itemType}[]`
      }
      return 'array'
    }
    return type
  }
  if (Array.isArray(prop['enum']))
    return (prop['enum'] as unknown[]).map((v) => String(v)).join(' | ')
  if (Array.isArray(prop['anyOf']) || Array.isArray(prop['oneOf'])) return 'union'
  if (typeof prop['$ref'] === 'string') return 'object'
  return 'any'
}

/** Render a tool's input schema as a parameter table, or a "no parameters" note when it has none. */
function paramTable(schema: Record<string, unknown>, escapeAngleBrackets = false): string {
  const props = schema['properties']
  if (props === null || typeof props !== 'object' || Object.keys(props as object).length === 0) {
    return '_No parameters._'
  }
  const required = new Set(
    Array.isArray(schema['required'])
      ? (schema['required'] as unknown[]).map((v) => String(v))
      : [],
  )
  const rows = Object.entries(props as Record<string, unknown>)
    .map(([name, raw]) => {
      const prop = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const type = escapeCell(jsonSchemaType(prop))
      const req = required.has(name) ? 'yes' : 'no'
      const rawDescription = typeof prop['description'] === 'string' ? prop['description'] : ''
      const description = escapeAngleBrackets
        ? escapeAngleBracketsOutsideCode(rawDescription)
        : rawDescription
      return `| \`${name}\` | ${type} | ${req} | ${escapeCell(description)} |`
    })
    .join('\n')
  return `| Parameter | Type | Required | Description |\n| --- | --- | --- | --- |\n${rows}`
}

/** Render one tool as a Markdown section: heading, title, description, metadata, parameter table. */
function toolSection(
  entry: ToolManifestEntry,
  profiles?: readonly ToolProfile[],
  escapeAngleBrackets = false,
): string {
  const meta = [`Operation: \`${entry.operationType}\``]
  if (entry.requiresEvalFlag === true) {
    const flag =
      entry.evalTarget !== undefined ? `--allow-eval=${entry.evalTarget}` : '--allow-eval'
    meta.push(`Requires \`${flag}\``)
  }
  if (profiles !== undefined && profiles.length > 0) {
    meta.push(`Profiles: ${profiles.map((profile) => `\`${profile}\``).join(', ')}`)
  }
  const lines = [`### \`${entry.name}\``, '']
  if (entry.title !== undefined) lines.push(`**${entry.title}**`, '')
  const description = escapeAngleBrackets
    ? escapeAngleBracketsOutsideCode(entry.description)
    : entry.description
  lines.push(
    description,
    '',
    `- ${meta.join(' · ')}`,
    '',
    paramTable(entry.inputJsonSchema, escapeAngleBrackets),
    '',
  )
  return lines.join('\n')
}

/** Title-case an operation type into a group heading, e.g. `command` -> `Command tools`. */
function groupHeading(operationType: string): string {
  const titled = operationType.charAt(0).toUpperCase() + operationType.slice(1)
  return `${titled} tools`
}

/**
 * GitHub-style heading anchor: lowercase, drop punctuation EXCEPT hyphen and underscore (GitHub
 * keeps both), then spaces to hyphens. Keeping `_` matters for operation types like `window_info`,
 * whose heading anchors to `window_info-tools` — stripping the underscore would break the ToC link.
 */
function anchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-')
}

/** Normalize blank-line runs and end with a single LF newline for byte-for-byte sync checks. */
function finalizeMarkdown(lines: readonly string[]): string {
  return `${lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`
}

/**
 * Render a tool manifest to a self-describing Markdown reference. Tools are sorted by name and
 * grouped by operation type, with a table of contents; the output is deterministic so a committed
 * copy can be byte-compared by the sync test. Pass the manifest from
 * `dispatcher.listManifest()` (build it with `allowEval: true` to include the eval-gated tools,
 * which are then marked with their required `--allow-eval` target).
 */
export function renderToolReference(
  manifest: readonly ToolManifestEntry[],
  options: RenderToolReferenceOptions = {},
): string {
  const sorted = [...manifest].sort((a, b) => compareAscii(a.name, b.name))
  const groups = new Map<string, ToolManifestEntry[]>()
  for (const entry of sorted) {
    const group = groups.get(entry.operationType) ?? []
    group.push(entry)
    groups.set(entry.operationType, group)
  }
  const operationTypes = [...groups.keys()].sort(compareAscii)
  const hasEvalGated = sorted.some((e) => e.requiresEvalFlag === true)
  const hasProfiles =
    options.profilesByTool !== undefined &&
    sorted.some((e) => (options.profilesByTool?.get(e.name)?.length ?? 0) > 0)

  const out: string[] = ['# Tool reference', '']
  out.push(
    '> Generated from the dispatcher manifest — do not edit by hand. Run `pnpm docs:tools` to regenerate.',
    '',
  )
  out.push(
    `The server exposes ${sorted.length} tools across ${operationTypes.length} operation ${
      operationTypes.length === 1 ? 'type' : 'types'
    }.${
      hasEvalGated
        ? ' Tools marked with a "Requires `--allow-eval…`" label register only when the eval policy permits that target.'
        : ''
    }${
      hasProfiles
        ? ` Each tool's \`Profiles\` badge lists the \`--tool-profile\` values that expose it (\`${DEFAULT_TOOL_PROFILE}\` is the default).`
        : ''
    }`,
    '',
  )
  const relatedLinks = [
    'For the call sequence that checks a UI change end to end, see [Verify a desktop change](docs/guides/verify-desktop-change.md).',
  ]
  if (options.pluginReferencePath !== undefined) {
    relatedLinks.push(
      `For first-party opt-in plugin tools, see [Plugin tool reference](${options.pluginReferencePath}).`,
    )
  }
  out.push(relatedLinks.join(' '), '')

  out.push('## Contents', '')
  for (const operationType of operationTypes) {
    const heading = groupHeading(operationType)
    out.push(`- [${heading}](#${anchor(heading)}) (${groups.get(operationType)?.length ?? 0})`)
  }
  out.push('')

  for (const operationType of operationTypes) {
    out.push(`## ${groupHeading(operationType)}`, '')
    for (const entry of groups.get(operationType) ?? []) {
      out.push(toolSection(entry, options.profilesByTool?.get(entry.name)))
    }
  }

  return finalizeMarkdown(out)
}

/** Format declared plugin requirements as a single metadata string, or `undefined` when empty. */
function formatRequirements(requirements?: PluginRequirements): string | undefined {
  if (requirements === undefined) return undefined
  const parts: string[] = []
  const evalTargets = [...(requirements.evalTargets ?? [])].sort(compareAscii)
  if (evalTargets.length > 0) {
    parts.push(`eval targets ${evalTargets.map((target) => `\`${target}\``).join(', ')}`)
  }
  const capabilities = [...(requirements.transportCapabilities ?? [])].sort(compareAscii)
  if (capabilities.length > 0) {
    parts.push(`transport capabilities ${capabilities.map((cap) => `\`${cap}\``).join(', ')}`)
  }
  return parts.length > 0 ? parts.join('; ') : undefined
}

/**
 * Render the first-party plugin tool catalog to a self-describing Markdown reference. Plugins,
 * tools, CLI aliases, requirements, and error codes are sorted deterministically and omit volatile
 * package versions or timestamps so release bumps do not create spurious doc drift.
 */
export function renderPluginToolReference(
  plugins: readonly PluginToolCatalogEntry[],
  options: RenderPluginToolReferenceOptions = {},
): string {
  const coreReferencePath = options.coreReferencePath ?? '../../TOOL-REFERENCE.md'
  const pluginsGuidePath = options.pluginsGuidePath ?? '../guides/plugins.md'
  const sortedPlugins = [...plugins].sort((a, b) => compareAscii(a.dirName, b.dirName))
  const totalTools = sortedPlugins.reduce((sum, plugin) => sum + plugin.tools.length, 0)
  const hasEvalGated = sortedPlugins.some((plugin) =>
    plugin.tools.some((entry) => entry.requiresEvalFlag === true),
  )

  const out: string[] = ['# Plugin tool reference', '']
  out.push(
    '> Generated from the live first-party plugin manifests — do not edit by hand. Run `pnpm docs:tools` to regenerate.',
    '',
  )
  out.push(
    `This catalog documents ${totalTools} namespaced ${
      totalTools === 1 ? 'tool' : 'tools'
    } across ${sortedPlugins.length} first-party ${
      sortedPlugins.length === 1 ? 'plugin' : 'plugins'
    }. Plugins are opt-in and loaded explicitly via \`--plugin <name|path>\` (they compose independently of \`--tool-profile\`).${
      hasEvalGated
        ? ' Tools marked with a "Requires `--allow-eval…`" label register only when the eval policy permits that target.'
        : ''
    }`,
    '',
  )
  out.push(
    `For core tools and \`--tool-profile\` membership, see [Tool reference](${coreReferencePath}). For loading, configuration, and troubleshooting, see [Load, configure, and diagnose plugins](${pluginsGuidePath}).`,
    '',
  )

  out.push('## Contents', '')
  for (const plugin of sortedPlugins) {
    const count = plugin.tools.length
    out.push(
      `- [${plugin.dirName}](#${anchor(plugin.dirName)}) — \`${plugin.packageName}\` (${count} ${
        count === 1 ? 'tool' : 'tools'
      })`,
    )
  }
  if (options.introspectionTool !== undefined) {
    out.push(
      `- [Plugin introspection](#${anchor('Plugin introspection')}) (\`${options.introspectionTool.name}\`)`,
    )
  }
  out.push('')

  for (const plugin of sortedPlugins) {
    out.push(`## ${plugin.dirName}`, '')
    const description = plugin.description?.trim()
    if (description !== undefined && description.length > 0) {
      out.push(escapeAngleBracketsOutsideCode(description), '')
    }
    const readmeSuffix = plugin.readmePath !== undefined ? ` ([README](${plugin.readmePath}))` : ''
    const aliases = [...(plugin.cliAliases ?? [])].sort(compareAscii)
    const enableLabel =
      aliases.length > 0
        ? `${aliases.map((alias) => `\`--plugin ${alias}\``).join(', ')} (or \`--plugin ${plugin.packageName}\`)`
        : `\`--plugin ${plugin.packageName}\``

    out.push(`- Package: \`${plugin.packageName}\`${readmeSuffix}`)
    out.push(`- Enable: ${enableLabel}`)
    out.push(`- Namespace: \`${plugin.namespace}\` (\`${plugin.namespace}_*\`)`)

    const formattedRequirements = formatRequirements(plugin.requirements)
    if (formattedRequirements !== undefined) {
      out.push(`- Requirements: ${formattedRequirements}`)
    }
    const errorCodes = [...(plugin.errorCodes ?? [])].sort(compareAscii)
    if (errorCodes.length > 0) {
      out.push(`- Error codes: ${errorCodes.map((code) => `\`${code}\``).join(', ')}`)
    }
    out.push('')

    const sortedTools = [...plugin.tools].sort((a, b) => compareAscii(a.name, b.name))
    if (sortedTools.length === 0) {
      out.push('_No tools._', '')
    } else {
      for (const entry of sortedTools) {
        out.push(toolSection(entry, undefined, true))
      }
    }
  }

  if (options.introspectionTool !== undefined) {
    out.push(
      '## Plugin introspection',
      '',
      'Registered automatically whenever at least one plugin is loaded (absent on a plugin-free server to keep the core manifest lean).',
      '',
      toolSection(options.introspectionTool, undefined, true),
    )
  }

  return finalizeMarkdown(out)
}
