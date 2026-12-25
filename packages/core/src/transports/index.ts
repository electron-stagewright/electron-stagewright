/**
 * Public surface of the transports module.
 *
 * @module
 */

export type {
  TransportId,
  SessionId,
  TransportCapabilities,
  WindowRef,
  WindowDescriptor,
  SurfaceKind,
  SurfaceCapabilities,
  SurfaceDescriptor,
  LaunchOptions,
  AttachOptions,
  InjectOptions,
  StopOptions,
  StopResult,
  ReloadOptions,
  NavigateRequest,
  NavigateResult,
  WindowSize,
  WindowSizeRequest,
  WindowSizeResult,
  WebStorageArea,
  WebStorageRequest,
  WebStorageResponse,
  ScreenshotOptions,
  InteractionOptions,
  ClickOptions,
  PressOptions,
  ScrollOptions,
  IpcChannel,
  ConsoleStream,
  ConsoleEntry,
  ConsoleLogsResult,
  DialogAction,
  DialogType,
  DialogPolicy,
  DialogEvent,
  DialogEventsOptions,
  DialogEventsResult,
  NetworkCaptureFilter,
  NetworkAbortReason,
  NetworkEvent,
  NetworkEventsOptions,
  NetworkEventsResult,
  NetworkStub,
  NetworkStubResponse,
  ClockTime,
  ClockInstallOptions,
  StorageCookie,
  CookieFilter,
  StorageOrigin,
  StorageSnapshot,
  FileDialogArmResult,
  FileDialogEvent,
  FileDialogOptions,
  FileDialogResponse,
  FileDialogState,
  NativeMenu,
  NativeMenuItem,
  MenuInvokeResult,
  NotificationCaptureFilter,
  NativeNotification,
  NativeTray,
  TrayEventName,
  TrayInvokeResult,
  TransportSession,
  EvaluateOptions,
  ITransport,
} from './types.js'

export { assertCapability } from './capabilities.js'
export { assertLoopbackAttachTarget, isLoopbackCdpUrl, isLoopbackHost } from './loopback.js'

export { stockElectronApp } from './credential-store.js'
export { lastSwitchValue } from './launch-args.js'

export { PlaywrightElectronTransport } from './playwright-electron.js'
export { CDPTransport } from './cdp.js'
export { InjectorTransport } from './injector.js'
