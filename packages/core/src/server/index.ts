/**
 * Public surface of the server module — the dispatcher, session manager, logger,
 * and the assembly entry point.
 *
 * @module
 */

export {
  Dispatcher,
  type DispatchOptions,
  type DispatcherOptions,
  type McpToolManifestEntry,
  type ToolManifestEntry,
} from './dispatcher.js'

export { anyEvalAllowed, normalizeEvalPolicy, type EvalPolicy } from './eval-policy.js'

export {
  isSecretEnvAllowed,
  isValidSecretEnvVarName,
  normalizeSecretEnvPatterns,
  parseSecretEnvSpec,
  type SecretEnvResolver,
} from './secret-env.js'

export {
  DEFAULT_SESSION_ENDING_TIMEOUT_MS,
  SessionManager,
  type ManagedSession,
  type SessionEndEvent,
  type SessionEndListener,
  type SessionEndReason,
  type SessionEndingEvent,
  type SessionEndingListener,
  type SessionLaunchMetadata,
  type SessionManagerOptions,
} from './session-manager.js'

export { TransportRegistry, type TransportRegistryOptions } from './transport-registry.js'

export { SnapshotStore } from './snapshot-store.js'

export {
  ServerStatus,
  type LastServerError,
  type LastSessionError,
  type ServerStatusReader,
} from './status.js'

export {
  StderrLogger,
  NOOP_LOGGER,
  SLOW_OP_THRESHOLD_MS,
  truncateForLog,
  type Logger,
  type LogLevel,
  type LogFields,
  type StderrLoggerOptions,
} from './logger.js'

export {
  MAX_PROGRESS_NOTIFICATIONS,
  MIN_PROGRESS_INTERVAL_MS,
  withElapsedProgress,
  withProgressPhases,
  type ElapsedProgressOptions,
  type ProgressPhasesOptions,
  type ProgressPhaseSetter,
} from './progress.js'

export {
  type ConnectStdioOptions,
  createServer,
  type CreateServerOptions,
  type StagewrightServer,
} from './server.js'
