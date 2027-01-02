/**
 * MCP server assembly — wires the {@link Dispatcher}, {@link SessionManager},
 * {@link Logger}, and the tool set into a `McpServer` and exposes it over the
 * stdio transport.
 *
 * `createServer` builds the object graph but does not connect a transport, so
 * callers (the CLI, tests) decide when and how to attach one. `connectStdio`
 * is the production path, and closes the server when the host closes stdin; `close`
 * tears the server down and disposes every live session so no launched Electron
 * process is orphaned.
 *
 * @module
 */

import process from 'node:process'
import type { Readable, Writable } from 'node:stream'

import { type McpServer, StdioServerTransport } from './mcp-sdk.js'

import { definePluginsInfoTool, loadPlugins } from '../plugins/index.js'
import type { LoadedPluginInfo, StagewrightPlugin } from '../plugins/index.js'
import { registerAgentResources } from '../resources/index.js'
import { ArtifactStore, registerArtifactResources } from '../resources/artifacts.js'
import { EvidenceMcpServer } from './evidence-mcp-server.js'
import {
  DEFAULT_TOOL_PROFILE,
  DEFAULT_TOOLS,
  excludedCoreToolProfileHints,
  resolveCoreToolProfile,
  type ToolProfile,
} from '../tools/index.js'
import type { AnyToolDefinition } from '../tools/types.js'
import { VERSION } from '../version.js'
import { Dispatcher } from './dispatcher.js'
import { recipeCoverageNote } from './recipe-coverage.js'
import type { EvalPolicy } from './eval-policy.js'
import { type Logger, type LogLevel, StderrLogger } from './logger.js'
import { SessionManager } from './session-manager.js'
import { SnapshotStore } from './snapshot-store.js'
import { TransportRegistry } from './transport-registry.js'

/** Server name advertised to MCP clients. */
const SERVER_NAME = '@electron-stagewright/core'
/**
 * Server version advertised to MCP clients (the `initialize` `serverInfo.version`) and passed to the
 * plugin loader's core-compatibility check. Sourced from package.json via `version.ts` so it never
 * drifts from the published manifest.
 */
const SERVER_VERSION = VERSION

/** Options for {@link createServer}. */
export interface CreateServerOptions {
  /**
   * Enable eval-gated tools, optionally per target (ADR-014). A back-compat `boolean`
   * (`true` → both targets, `false`/absent → neither) or an explicit per-target
   * {@link EvalPolicy} (e.g. `{ main: false, renderer: true }`). Tools whose target the
   * policy does not permit are not registered and never appear in `tools/list`.
   */
  readonly allowEval?: boolean | EvalPolicy
  /** Logger to use. Defaults to a {@link StderrLogger} at {@link CreateServerOptions.logLevel}. */
  readonly logger?: Logger
  /** Level for the default logger when no `logger` is supplied. Defaults to `info`. */
  readonly logLevel?: LogLevel
  /** Tools to register. Defaults to the core tools selected by {@link CreateServerOptions.toolProfile} (`essential` by default). */
  readonly tools?: Iterable<AnyToolDefinition>
  /**
   * Explicit core-tool profile. Defaults to `essential`. Eval-gated tools and explicitly loaded
   * plugins compose with this profile independently. Cannot be combined with
   * {@link CreateServerOptions.tools}, whose caller-supplied collection is authoritative.
   */
  readonly toolProfile?: ToolProfile
  /**
   * First-party plugins to load (ADR-004). Each is validated, its tools registered under
   * `<plugin>_<tool>` and its error codes under `<plugin>.CODE`, its `setup` run, and its
   * `teardown` invoked on {@link StagewrightServer.close}. Plugins are passed explicitly —
   * the server never auto-scans for them.
   */
  readonly plugins?: Iterable<StagewrightPlugin>
  /**
   * Raw config values per plugin name (ADR-004). A plugin with a `configSchema` validates
   * `pluginConfigs[plugin.name]` against it and receives the parsed result in `setup`.
   */
  readonly pluginConfigs?: Readonly<Record<string, unknown>>
  /** Transport registry. Defaults to the built-in set (Playwright/CDP/Injector). */
  readonly transports?: TransportRegistry
  /** Default directory the screenshot tool writes into; relative paths resolve at startup. */
  readonly screenshotDir?: string
  /**
   * Optional root directory `electron_launch`'s `main` / `executablePath` / `cwd` are confined to.
   * Unset means no confinement (paths may be anywhere). Resolved to an absolute path at startup.
   */
  readonly appRoot?: string
  /** Optional Electron main entry used when `electron_launch` omits its own entry arguments. */
  readonly launchDefaultMain?: string
  /**
   * Operator-allowlisted env var patterns (`exact` or `PREFIX_*`) readable by typing tools via
   * `textFromEnv`. Empty/unset disables `textFromEnv` (default-deny).
   */
  readonly allowSecretEnv?: readonly string[]
  /** Optional environment map for `textFromEnv` resolution (defaults to `process.env`). */
  readonly secretEnv?: Readonly<Record<string, string | undefined>>
  /** Clock injection for deterministic timing in tests. */
  readonly now?: () => number
  /**
   * Backstop timeout (ms) for a single tool dispatch (ADR-011): a handler that does not settle
   * within this budget resolves with a retryable `OPERATION_TIMEOUT` instead of hanging the agent
   * on a frozen app. Must exceed the longest per-tool budget (the wait family's 60s clamp); `0`
   * disables the backstop. Defaults to the dispatcher's `DEFAULT_OPERATION_TIMEOUT_MS` (120s).
   */
  readonly operationTimeoutMs?: number
}

/** Options for {@link StagewrightServer.connectStdio}. Both streams default to the process's own. */
export interface ConnectStdioOptions {
  readonly stdin?: Readable
  readonly stdout?: Writable
}

/** The assembled server and its collaborators. */
export interface StagewrightServer {
  /**
   * The underlying `@modelcontextprotocol/server` v2 `McpServer` (for advanced embedders /
   * notifications). Embedders must pass v2 transports and handlers.
   */
  readonly mcp: McpServer
  /** The tool dispatcher. */
  readonly dispatcher: Dispatcher
  /** The session registry. */
  readonly sessions: SessionManager
  /** The transport registry. */
  readonly transports: TransportRegistry
  /** The per-session snapshot store. */
  readonly snapshots: SnapshotStore
  /**
   * Connect over stdio (reads stdin / writes protocol frames to stdout). When stdin ends or
   * closes, the host has gone away, so the server closes itself and disposes every session.
   */
  connectStdio(options?: ConnectStdioOptions): Promise<void>
  /**
   * Close the MCP server and dispose every live session. Repeated calls share the first call's
   * outcome.
   */
  close(): Promise<void>
  /**
   * Settles with the outcome of the first {@link close}, however it was triggered (a direct call
   * or stdin closing after {@link connectStdio}). It rejects when teardown failed.
   */
  readonly closed: Promise<void>
}

/**
 * Assemble a server: build a {@link SessionManager} and {@link Dispatcher}, load any
 * configured plugins, register the core + plugin tool set, and bind the tools onto a
 * fresh `McpServer`. No transport is connected until {@link StagewrightServer.connectStdio}.
 *
 * Async because a plugin's `setup` hook may be async; loading fails CLOSED, so a bad
 * plugin rejects `createServer` (and tears down any already-loaded plugins) rather than
 * yielding a half-initialised server.
 */
export async function createServer(opts: CreateServerOptions = {}): Promise<StagewrightServer> {
  if (opts.tools !== undefined && opts.toolProfile !== undefined) {
    throw new Error('createServer options "tools" and "toolProfile" are mutually exclusive.')
  }
  const toolProfile = opts.toolProfile ?? DEFAULT_TOOL_PROFILE
  const coreTools = [...(opts.tools ?? resolveCoreToolProfile(DEFAULT_TOOLS, toolProfile))]
  const logger = opts.logger ?? new StderrLogger({ level: opts.logLevel ?? 'info' })
  const sessions = new SessionManager({ logger })
  const artifacts = new ArtifactStore()
  const transports = opts.transports ?? new TransportRegistry()
  const snapshots = new SnapshotStore()
  // Refs from before a reconnect may name nodes of a reloaded renderer; force a fresh snapshot.
  sessions.onSessionReconnect((sessionId) => snapshots.clear(sessionId))
  const dispatcher = new Dispatcher({
    sessions,
    artifacts,
    transports,
    snapshots,
    logger,
    allowEval: opts.allowEval ?? false,
    toolProfile: opts.tools === undefined ? toolProfile : 'custom',
    ...(opts.screenshotDir !== undefined ? { screenshotDir: opts.screenshotDir } : {}),
    ...(opts.appRoot !== undefined ? { appRoot: opts.appRoot } : {}),
    ...(opts.launchDefaultMain !== undefined ? { launchDefaultMain: opts.launchDefaultMain } : {}),
    ...(opts.allowSecretEnv !== undefined ? { allowSecretEnv: opts.allowSecretEnv } : {}),
    ...(opts.secretEnv !== undefined ? { secretEnv: opts.secretEnv } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.operationTimeoutMs !== undefined
      ? { operationTimeoutMs: opts.operationTimeoutMs }
      : {}),
    ...(opts.tools === undefined
      ? { excludedToolProfileHints: excludedCoreToolProfileHints(DEFAULT_TOOLS, toolProfile) }
      : {}),
  })

  // Load plugins first (validates, namespaces, registers codes, runs setup). On any
  // failure the loader has already torn down the partial set, so we just propagate.
  const pluginResult = opts.plugins
    ? await loadPlugins(opts.plugins, {
        coreVersion: SERVER_VERSION,
        ...(opts.pluginConfigs !== undefined ? { configs: opts.pluginConfigs } : {}),
        context: {
          onSessionEnding: (listener) => sessions.onSessionEnding(listener),
          onSessionEnd: (listener) => sessions.onSessionEnd(listener),
        },
      })
    : undefined

  // Surface likely operator mistakes: configs are keyed by plugin name, so a typo (or a
  // forgotten --plugin) would silently fall back to the plugin's default config otherwise.
  // Warn rather than throw — an extra config key is not fatal.
  if (opts.pluginConfigs !== undefined) {
    const loadedNames = new Set((pluginResult?.loaded ?? []).map((plugin) => plugin.name))
    const orphanedKeys = Object.keys(opts.pluginConfigs).filter((key) => !loadedNames.has(key))
    if (orphanedKeys.length > 0) {
      logger.warn('Plugin config supplied for unloaded plugins; the config was ignored', {
        configKeys: orphanedKeys,
      })
    }
  }

  // Register core tools, then plugin tools. We build introspection only AFTER plugin registration:
  // a tool with requiresEvalFlag may be intentionally absent under the current policy, and the
  // agent needs that actual state rather than the plugin's merely declared tool list. Register the
  // introspection tool only when plugins are present, so a plugin-free server stays lean.
  // If registration throws after plugins loaded (e.g. a defensive duplicate-name guard), tear the
  // plugins back down before failing.
  try {
    dispatcher.registerAll(coreTools)
    if (pluginResult && pluginResult.loaded.length > 0) {
      dispatcher.registerAll(pluginResult.tools)
      const pluginsInfo: LoadedPluginInfo[] = pluginResult.loaded.map((plugin) => ({
        name: plugin.name,
        version: plugin.version,
        state: 'enabled',
        tools: plugin.tools.map((tool) => {
          if (dispatcher.has(tool.name)) return { name: tool.name, state: 'enabled' }
          return {
            name: tool.name,
            state: 'disabled',
            disabledReason: {
              kind: 'eval_policy_disabled',
              target: tool.evalTarget ?? 'any',
            },
          }
        }),
        errorCodes: plugin.errorCodes,
        ...(plugin.introspection?.requirements !== undefined
          ? { requirements: plugin.introspection.requirements }
          : {}),
        ...(plugin.effectiveConfig !== undefined
          ? { effectiveConfig: plugin.effectiveConfig }
          : {}),
      }))
      dispatcher.register(definePluginsInfoTool(pluginsInfo))
    }
  } catch (err) {
    if (pluginResult) await pluginResult.teardownAll()
    throw err
  }

  // Declare the `tools` capability explicitly: the dispatcher serves tools/list and
  // tools/call via its own low-level request handlers (so validation failures become
  // agent-UX envelopes, not raw -32602), bypassing registerTool — which is what would
  // otherwise declare this capability. listChanged is false: the tool set is fixed once
  // plugins are loaded, before any transport connects.
  const recipeNote = recipeCoverageNote(
    (name) => dispatcher.has(name),
    opts.tools === undefined ? toolProfile : 'custom',
    DEFAULT_TOOLS,
  )
  const mcp = new EvidenceMcpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: { listChanged: false } },
      // Surfaced in InitializeResult so a host can prime the model with the cross-tool conventions
      // every tool would otherwise re-teach — the protocol-native channel for ADR-007's agent-UX rules.
      instructions: [
        'Every tool returns a JSON envelope discriminated by `ok`. On failure, branch on the stable',
        '`code` (not the prose `error`); `retryable` says whether retrying may help and `next_actions`',
        'suggests the recovery call. Start a session with electron_launch (or electron_attach), then',
        'thread the returned `session_id` through every later call, and end it with electron_stop.',
        'Read state with electron_snapshot({ format: "text" }) (compact, far fewer tokens than JSON;',
        'pass since: "last" for deltas) or electron_find, and assert with the expect_* family.',
        ...(opts.tools === undefined && toolProfile !== 'full'
          ? [
              `Active core tool profile: ${toolProfile} (--tool-profile ${
                toolProfile === 'minimal'
                  ? 'essential|testing|debug|full'
                  : toolProfile === 'essential'
                    ? 'testing|debug|full'
                    : 'full'
              } widens it).`,
            ]
          : []),
        'The electron_eval_* tools appear only when the eval policy permits their target: --allow-eval',
        'for both, or --allow-eval=main / --allow-eval=renderer for least privilege. Long-running',
        'calls may emit optional MCP progress notifications when the host requests them; hosts may',
        'ignore those updates, so always rely on the final tool response for completion and outcome.',
        'Screenshots and trace exports may include an artifact and resource_link. Read that MCP',
        'resource before artifact.expires_at; the local path remains available after the link expires.',
        'To check a UI change end to end, follow the resource stagewright://docs/verify-desktop-change.',
        ...(recipeNote !== undefined ? [recipeNote] : []),
      ].join(' '),
    },
  )
  dispatcher.bindToMcpServer(mcp, () => mcp.supportsResourceLinks)
  registerArtifactResources(mcp, artifacts)
  registerAgentResources(mcp, {
    activeProfile: opts.tools === undefined ? toolProfile : 'custom',
    visibleCoreToolCount: coreTools.filter((tool) => dispatcher.has(tool.name)).length,
    visibleToolCount: dispatcher.list().length,
    ...(recipeNote !== undefined ? { recipeNote } : {}),
  })

  let closing: Promise<void> | undefined
  let settleClosed!: { resolve: () => void; reject: (error: unknown) => void }
  const closed = new Promise<void>((resolve, reject) => {
    settleClosed = { resolve, reject }
  })
  // Embedders that never observe `closed` must not see an unhandled rejection.
  closed.catch(() => {})

  const teardown = async (): Promise<void> => {
    // Dispose sessions and tear down plugins even if the MCP close rejects — a failed
    // protocol shutdown must never leave a launched Electron process orphaned or leak
    // a plugin's registered error codes.
    try {
      await mcp.close()
    } finally {
      artifacts.close()
      snapshots.clearAll()
      await sessions.disposeAll()
      if (pluginResult) await pluginResult.teardownAll()
    }
  }
  const close = (): Promise<void> => {
    if (closing === undefined) {
      closing = teardown()
      closing.then(settleClosed.resolve, settleClosed.reject)
    }
    return closing
  }

  return {
    mcp,
    dispatcher,
    sessions,
    transports,
    snapshots,
    closed,
    close,
    async connectStdio(options: ConnectStdioOptions = {}): Promise<void> {
      const stdin = options.stdin ?? process.stdin
      // A launched app keeps the event loop alive, so end-of-input or a transport that closes
      // itself (stdout EPIPE, oversize input; it then pauses stdin) must tear the server down.
      const shutdownOn = (reason: string) => (): void => {
        if (closing !== undefined) return
        logger.info('Shutting down', { reason })
        close().catch((err: unknown) => {
          logger.error('Error during shutdown', {
            error: err instanceof Error ? err.message : String(err),
          })
        })
      }
      stdin.once('end', shutdownOn('stdin closed'))
      stdin.once('close', shutdownOn('stdin closed'))
      const transport = new StdioServerTransport(stdin, options.stdout ?? process.stdout)
      // Deferred so a close fired from inside teardown's own mcp.close() sees `closing` set.
      const onTransportClosed = shutdownOn('stdio transport closed')
      transport.onclose = () => queueMicrotask(onTransportClosed)
      await mcp.connect(transport)
    },
  }
}
