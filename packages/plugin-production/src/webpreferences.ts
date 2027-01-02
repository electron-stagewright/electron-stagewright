/**
 * Runtime Electron `webPreferences` security posture inspection.
 *
 * Runs a fixed, read-only main-process inspection body via `session.evaluate('main', ...)`
 * (gated behind `--allow-eval=main` and `supportsMainEval`) to collect effective `webPreferences`
 * across all open `BrowserWindow` and non-DevTools `webContents` instances.
 *
 * @module
 */

import { clip } from './checks-types.js'

/**
 * Security-relevant effective `webPreferences` read from one `webContents`.
 *
 * A `null` value means the flag was unavailable or omitted by Electron's
 * `getLastWebPreferences()` (for example, `navigateOnDragDrop` on Electron 45).
 */
export interface WebPreferencesSnapshot {
  readonly nodeIntegration: boolean | null
  readonly contextIsolation: boolean | null
  readonly sandbox: boolean | null
  readonly webSecurity: boolean | null
  readonly nodeIntegrationInWorker: boolean | null
  readonly nodeIntegrationInSubFrames: boolean | null
  readonly allowRunningInsecureContent: boolean | null
  readonly experimentalFeatures: boolean | null
  readonly webviewTag: boolean | null
  readonly navigateOnDragDrop: boolean | null
}

function createNullWebPreferences(): WebPreferencesSnapshot {
  return {
    nodeIntegration: null,
    contextIsolation: null,
    sandbox: null,
    webSecurity: null,
    nodeIntegrationInWorker: null,
    nodeIntegrationInSubFrames: null,
    allowRunningInsecureContent: null,
    experimentalFeatures: null,
    webviewTag: null,
    navigateOnDragDrop: null,
  }
}

/** Raw per-webContents row returned by {@link INSPECT_WEBPREFERENCES_BODY}. */
export interface RawInspectedWebContents {
  readonly web_contents_id: number
  readonly window_id?: number
  readonly type: string
  readonly title: string
  readonly url: string
  readonly available: boolean
  readonly web_preferences: WebPreferencesSnapshot
}

/** Raw payload returned from the main process by {@link INSPECT_WEBPREFERENCES_BODY}. */
export type RawWebPreferencesInspection =
  | {
      readonly ok: true
      readonly skipped_devtools?: number
      readonly entries: readonly RawInspectedWebContents[]
    }
  | {
      readonly ok: false
      readonly error?: string
    }

const MAX_ERROR_MESSAGE_LENGTH = 500

/** Bound untrusted main-process or transport error strings before returning them to an agent. */
export function clipErrorMessage(value: string): string {
  return value.length <= MAX_ERROR_MESSAGE_LENGTH
    ? value
    : `${value.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
}

/** One security violation on a live `BrowserWindow` or `webContents`. */
export interface WebPreferencesFinding {
  readonly web_contents_id: number
  readonly window_id?: number
  readonly setting:
    | 'nodeIntegration'
    | 'contextIsolation'
    | 'sandbox'
    | 'webSecurity'
    | 'nodeIntegrationInWorker'
    | 'nodeIntegrationInSubFrames'
    | 'allowRunningInsecureContent'
    | 'experimentalFeatures'
    | 'webviewTag'
    | 'navigateOnDragDrop'
    | 'webPreferences'
  readonly actual: boolean | null
  readonly expected: boolean | 'inspectable'
  readonly recommendation: string
}

/** Normalized per-window/webContents posture returned to the agent. */
export interface InspectedWindowSecurity {
  readonly web_contents_id: number
  readonly window_id?: number
  readonly type: string
  readonly title: string
  readonly url: string
  readonly secure: boolean
  readonly available: boolean
  readonly web_preferences: WebPreferencesSnapshot
  readonly findings: readonly WebPreferencesFinding[]
}

/** Options controlling {@link evaluateWebPreferencesInspection}. */
export interface WebPreferencesEvaluationOptions {
  readonly excludeWindowIds?: readonly number[]
  readonly allowWebSecurityFalse?: boolean
  readonly allowWebviewTag?: boolean
}

/** Evaluated posture across all non-excluded windows/webContents. */
export interface WebPreferencesEvaluation {
  readonly passed: boolean
  readonly checked_count: number
  readonly insecure_count: number
  readonly excluded_count: number
  readonly skipped_devtools: number
  readonly windows: readonly InspectedWindowSecurity[]
  readonly findings: readonly WebPreferencesFinding[]
  readonly recommendations: readonly string[]
}

/**
 * Self-contained main-process inspection body executed via `session.evaluate('main', ...)`.
 * Uses only the injected `electronApp` namespace and returns plain JSON-serializable data.
 */
export const INSPECT_WEBPREFERENCES_BODY = `
const E = electronApp;
const BrowserWindow = E && E.BrowserWindow;
const webContentsMod = E && E.webContents;
if (!BrowserWindow && !webContentsMod) {
  return { ok: false, error: 'BrowserWindow and webContents are unavailable in this main process' };
}

const hasOwn = Object.prototype.hasOwnProperty;
const boolOrNull = (value) => (typeof value === 'boolean' ? value : null);
const readOwnBool = (obj, key) => (hasOwn.call(obj, key) ? boolOrNull(obj[key]) : null);
const safeString = (fn) => {
  try {
    const out = fn();
    return typeof out === 'string' ? out : '';
  } catch {
    return '';
  }
};
const sanitizeUrl = (raw) => {
  if (!raw) return '';
  if (raw.slice(0, 5).toLowerCase() === 'data:') {
    const comma = raw.indexOf(',');
    return comma === -1 ? 'data:' : raw.slice(0, Math.min(comma, 48)) + ',...';
  }
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const q = raw.indexOf('?');
    const h = raw.indexOf('#');
    const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h);
    const base = cut === -1 ? raw : raw.slice(0, cut);
    const schemeEnd = base.indexOf('://');
    const afterScheme = schemeEnd === -1 ? 0 : schemeEnd + 3;
    const slashAfterHost = base.indexOf('/', afterScheme);
    const authorityEnd = slashAfterHost === -1 ? base.length : slashAfterHost;
    const at = base.lastIndexOf('@', authorityEnd - 1);
    return at >= afterScheme ? base.slice(0, afterScheme) + base.slice(at + 1) : base;
  }
};
const isDestroyed = (target) => {
  try {
    return !target || (typeof target.isDestroyed === 'function' && target.isDestroyed());
  } catch {
    return true;
  }
};
const readId = (target) => {
  try {
    return typeof target.id === 'number' && Number.isSafeInteger(target.id) && target.id >= 0
      ? target.id
      : -1;
  } catch {
    return -1;
  }
};

const windowMetaByWcId = new Map();
const allWebContents = [];
const seenWcIds = new Set();

const recordWindowWebContents = (wc, meta) => {
  if (isDestroyed(wc)) return;
  const wcId = readId(wc);
  if (wcId < 0) return;
  if (!windowMetaByWcId.has(wcId)) windowMetaByWcId.set(wcId, meta);
  if (!seenWcIds.has(wcId)) {
    seenWcIds.add(wcId);
    allWebContents.push(wc);
  }
};

if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
  let winList = [];
  try {
    winList = BrowserWindow.getAllWindows();
  } catch {
    winList = [];
  }
  for (const win of winList) {
    try {
      if (isDestroyed(win)) continue;
      const winId = readId(win);
      const meta = {
        windowId: winId >= 0 ? winId : undefined,
        title: safeString(() => win.getTitle()),
      };
      recordWindowWebContents(win.webContents, meta);
      if (typeof win.getBrowserViews === 'function') {
        try {
          for (const view of win.getBrowserViews()) {
            if (view && view.webContents) recordWindowWebContents(view.webContents, meta);
          }
        } catch {
          // Ignore unavailable or destroyed BrowserViews.
        }
      }
      if (win.contentView && Array.isArray(win.contentView.children)) {
        try {
          for (const child of win.contentView.children) {
            if (child && child.webContents) recordWindowWebContents(child.webContents, meta);
          }
        } catch {
          // Ignore unavailable or destroyed WebContentsViews.
        }
      }
    } catch {
      continue;
    }
  }
}

if (webContentsMod && typeof webContentsMod.getAllWebContents === 'function') {
  let wcList = [];
  try {
    wcList = webContentsMod.getAllWebContents();
  } catch {
    wcList = [];
  }
  for (const wc of wcList) {
    try {
      if (isDestroyed(wc)) continue;
      const wcId = readId(wc);
      if (wcId >= 0 && !seenWcIds.has(wcId)) {
        seenWcIds.add(wcId);
        allWebContents.push(wc);
      }
    } catch {
      continue;
    }
  }
}

const devToolsWcIds = new Set();
for (const wc of allWebContents) {
  try {
    if (isDestroyed(wc)) continue;
    const dt = wc.devToolsWebContents;
    if (dt && !isDestroyed(dt)) {
      const dtId = readId(dt);
      if (dtId >= 0) devToolsWcIds.add(dtId);
    }
  } catch {
    continue;
  }
}

const resolveWindowMeta = (wc, wcId) => {
  const existing = windowMetaByWcId.get(wcId);
  if (existing) return existing;
  if (BrowserWindow && typeof BrowserWindow.fromWebContents === 'function') {
    try {
      const owner = BrowserWindow.fromWebContents(wc);
      if (owner && !isDestroyed(owner)) {
        const winId = readId(owner);
        if (winId >= 0) {
          return { windowId: winId, title: safeString(() => owner.getTitle()) };
        }
      }
    } catch {
      // Ignore lookup failures for non-window contents.
    }
  }
  try {
    const host = wc.hostWebContents;
    if (host && !isDestroyed(host)) {
      const hostId = readId(host);
      if (hostId >= 0) {
        const hostMeta = windowMetaByWcId.get(hostId);
        if (hostMeta) return hostMeta;
      }
      if (BrowserWindow && typeof BrowserWindow.fromWebContents === 'function') {
        const owner = BrowserWindow.fromWebContents(host);
        if (owner && !isDestroyed(owner)) {
          const winId = readId(owner);
          if (winId >= 0) {
            return { windowId: winId, title: safeString(() => owner.getTitle()) };
          }
        }
      }
    }
  } catch {
    // Ignore unavailable hostWebContents.
  }
  return undefined;
};

let skippedDevtools = 0;
const entries = [];
for (const wc of allWebContents) {
  try {
    if (isDestroyed(wc)) continue;
    const wcId = readId(wc);
    if (wcId < 0) continue;
    const type = safeString(() => (typeof wc.getType === 'function' ? wc.getType() : 'unknown')) || 'unknown';
    const rawUrl = safeString(() => (typeof wc.getURL === 'function' ? wc.getURL() : ''));
    if (devToolsWcIds.has(wcId) || type === 'devtools' || rawUrl.toLowerCase().startsWith('devtools://')) {
      skippedDevtools += 1;
      continue;
    }
    const meta = resolveWindowMeta(wc, wcId);
    const title = (meta && meta.title) || safeString(() => (typeof wc.getTitle === 'function' ? wc.getTitle() : ''));
    let webPreferences = null;
    if (typeof wc.getLastWebPreferences === 'function') {
      try {
        const candidate = wc.getLastWebPreferences();
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          webPreferences = {
            nodeIntegration: readOwnBool(candidate, 'nodeIntegration'),
            contextIsolation: readOwnBool(candidate, 'contextIsolation'),
            sandbox: readOwnBool(candidate, 'sandbox'),
            webSecurity: readOwnBool(candidate, 'webSecurity'),
            nodeIntegrationInWorker: readOwnBool(candidate, 'nodeIntegrationInWorker'),
            nodeIntegrationInSubFrames: readOwnBool(candidate, 'nodeIntegrationInSubFrames'),
            allowRunningInsecureContent: readOwnBool(candidate, 'allowRunningInsecureContent'),
            experimentalFeatures: readOwnBool(candidate, 'experimentalFeatures'),
            webviewTag: readOwnBool(candidate, 'webviewTag'),
            navigateOnDragDrop: readOwnBool(candidate, 'navigateOnDragDrop'),
          };
        }
      } catch {
        webPreferences = null;
      }
    }
    if (webPreferences === null && isDestroyed(wc)) continue;
    const available = webPreferences !== null;
    entries.push({
      web_contents_id: wcId,
      ...(meta && typeof meta.windowId === 'number' ? { window_id: meta.windowId } : {}),
      type,
      title,
      url: sanitizeUrl(rawUrl),
      available,
      web_preferences: webPreferences || {
        nodeIntegration: null,
        contextIsolation: null,
        sandbox: null,
        webSecurity: null,
        nodeIntegrationInWorker: null,
        nodeIntegrationInSubFrames: null,
        allowRunningInsecureContent: null,
        experimentalFeatures: null,
        webviewTag: null,
        navigateOnDragDrop: null,
      },
    });
  } catch {
    continue;
  }
}

entries.sort((a, b) => a.web_contents_id - b.web_contents_id);
return { ok: true, skipped_devtools: skippedDevtools, entries };
`

const RECOMMENDATIONS = {
  nodeIntegration:
    'Set webPreferences.nodeIntegration to false and expose only minimal, validated IPC APIs via a preload script.',
  contextIsolation:
    'Set webPreferences.contextIsolation to true so preload scripts and page scripts run in separate JavaScript contexts.',
  sandbox:
    'Set webPreferences.sandbox to true so the renderer runs inside Chromium OS-level process sandboxing.',
  webSecurity:
    'Keep webPreferences.webSecurity enabled (true) so same-origin policy and mixed-content protections remain active.',
  nodeIntegrationInWorker:
    'Set webPreferences.nodeIntegrationInWorker to false so Web Workers cannot access Node.js APIs.',
  nodeIntegrationInSubFrames:
    'Set webPreferences.nodeIntegrationInSubFrames to false so embedded iframes do not receive Node.js or preload privileges.',
  allowRunningInsecureContent:
    'Set webPreferences.allowRunningInsecureContent to false so HTTPS pages cannot execute HTTP scripts or CSS (note: webSecurity: false enables it unless explicitly set to false).',
  experimentalFeatures:
    'Set webPreferences.experimentalFeatures to false to keep unstabilized Chromium features disabled in production.',
  webviewTag:
    'Disable webPreferences.webviewTag (prefer WebContentsView or BrowserWindow), or validate every tag via will-attach-webview and pass allowWebviewTag: true if required.',
  navigateOnDragDrop:
    'Set webPreferences.navigateOnDragDrop to false so dropping files or links onto the window cannot trigger navigation.',
  webPreferences:
    'webContents.getLastWebPreferences() was unavailable for this renderer; verify BrowserWindow webPreferences explicitly.',
} as const satisfies Record<WebPreferencesFinding['setting'], string>

/** Evaluate collected per-webContents `webPreferences` against Electron security defaults. */
export function evaluateWebPreferencesInspection(
  raw: RawWebPreferencesInspection,
  options: WebPreferencesEvaluationOptions = {},
): WebPreferencesEvaluation {
  if (!raw.ok) {
    const reason = raw.error?.trim()
    return {
      passed: false,
      checked_count: 0,
      insecure_count: 0,
      excluded_count: 0,
      skipped_devtools: 0,
      windows: [],
      findings: [],
      recommendations: [
        reason && reason.length > 0
          ? clipErrorMessage(reason)
          : 'Main-process webPreferences inspection failed; verify the Electron session is running.',
      ],
    }
  }

  const excluded = new Set(options.excludeWindowIds ?? [])
  const allowWebSecurityFalse = options.allowWebSecurityFalse === true
  const allowWebviewTag = options.allowWebviewTag === true
  const entries = raw.entries

  let excludedCount = 0
  const windows: InspectedWindowSecurity[] = []
  const allFindings: WebPreferencesFinding[] = []
  const recommendationSet = new Set<string>()

  for (const entry of entries) {
    if (entry.window_id !== undefined && excluded.has(entry.window_id)) {
      excludedCount += 1
      continue
    }

    const windowFindings: WebPreferencesFinding[] = []
    const base = {
      web_contents_id: entry.web_contents_id,
      ...(entry.window_id !== undefined ? { window_id: entry.window_id } : {}),
    }

    if (!entry.available) {
      windowFindings.push({
        ...base,
        setting: 'webPreferences',
        actual: null,
        expected: 'inspectable',
        recommendation: RECOMMENDATIONS.webPreferences,
      })
    } else {
      const prefs = entry.web_preferences
      if (prefs.nodeIntegration !== false) {
        windowFindings.push({
          ...base,
          setting: 'nodeIntegration',
          actual: prefs.nodeIntegration,
          expected: false,
          recommendation: RECOMMENDATIONS.nodeIntegration,
        })
      }
      if (prefs.contextIsolation !== true) {
        windowFindings.push({
          ...base,
          setting: 'contextIsolation',
          actual: prefs.contextIsolation,
          expected: true,
          recommendation: RECOMMENDATIONS.contextIsolation,
        })
      }
      if (prefs.sandbox !== true) {
        windowFindings.push({
          ...base,
          setting: 'sandbox',
          actual: prefs.sandbox,
          expected: true,
          recommendation: RECOMMENDATIONS.sandbox,
        })
      }
      if (!allowWebSecurityFalse && prefs.webSecurity !== true) {
        windowFindings.push({
          ...base,
          setting: 'webSecurity',
          actual: prefs.webSecurity,
          expected: true,
          recommendation: RECOMMENDATIONS.webSecurity,
        })
      }
      if (prefs.nodeIntegrationInWorker === true) {
        windowFindings.push({
          ...base,
          setting: 'nodeIntegrationInWorker',
          actual: prefs.nodeIntegrationInWorker,
          expected: false,
          recommendation: RECOMMENDATIONS.nodeIntegrationInWorker,
        })
      }
      if (prefs.nodeIntegrationInSubFrames === true) {
        windowFindings.push({
          ...base,
          setting: 'nodeIntegrationInSubFrames',
          actual: prefs.nodeIntegrationInSubFrames,
          expected: false,
          recommendation: RECOMMENDATIONS.nodeIntegrationInSubFrames,
        })
      }
      if (prefs.allowRunningInsecureContent === true) {
        windowFindings.push({
          ...base,
          setting: 'allowRunningInsecureContent',
          actual: prefs.allowRunningInsecureContent,
          expected: false,
          recommendation: RECOMMENDATIONS.allowRunningInsecureContent,
        })
      }
      if (prefs.experimentalFeatures === true) {
        windowFindings.push({
          ...base,
          setting: 'experimentalFeatures',
          actual: prefs.experimentalFeatures,
          expected: false,
          recommendation: RECOMMENDATIONS.experimentalFeatures,
        })
      }
      if (!allowWebviewTag && prefs.webviewTag === true) {
        windowFindings.push({
          ...base,
          setting: 'webviewTag',
          actual: prefs.webviewTag,
          expected: false,
          recommendation: RECOMMENDATIONS.webviewTag,
        })
      }
      if (prefs.navigateOnDragDrop === true) {
        windowFindings.push({
          ...base,
          setting: 'navigateOnDragDrop',
          actual: prefs.navigateOnDragDrop,
          expected: false,
          recommendation: RECOMMENDATIONS.navigateOnDragDrop,
        })
      }
    }

    for (const finding of windowFindings) {
      allFindings.push(finding)
      recommendationSet.add(finding.recommendation)
    }

    const normalizedPrefs: WebPreferencesSnapshot = entry.available
      ? entry.web_preferences
      : createNullWebPreferences()

    windows.push({
      ...base,
      type: clip(entry.type),
      title: clip(entry.title),
      url: clip(entry.url),
      secure: windowFindings.length === 0,
      available: entry.available,
      web_preferences: normalizedPrefs,
      findings: windowFindings,
    })
  }

  const insecureCount = windows.filter((window) => !window.secure).length
  return {
    passed: allFindings.length === 0 && windows.length > 0,
    checked_count: windows.length,
    insecure_count: insecureCount,
    excluded_count: excludedCount,
    skipped_devtools: raw.skipped_devtools ?? 0,
    windows,
    findings: allFindings,
    recommendations: [...recommendationSet],
  }
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isNullableBool(value: unknown): value is boolean | null {
  return typeof value === 'boolean' || value === null
}

function readOwnNullableBool(
  obj: Record<string, unknown>,
  key: keyof WebPreferencesSnapshot,
): boolean | null | undefined {
  if (!Object.hasOwn(obj, key)) return undefined
  const value = obj[key]
  return isNullableBool(value) ? value : undefined
}

/** Validate the untrusted shape returned from main-process evaluation. */
export function parseRawWebPreferencesInspection(
  value: unknown,
): RawWebPreferencesInspection | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (!Object.hasOwn(record, 'ok') || typeof record['ok'] !== 'boolean') return undefined
  if (!record['ok']) {
    const rawError = Object.hasOwn(record, 'error') ? record['error'] : undefined
    if (rawError !== undefined && typeof rawError !== 'string') return undefined
    return {
      ok: false,
      ...(typeof rawError === 'string' ? { error: clipErrorMessage(rawError) } : {}),
    }
  }
  const skippedDevtools = Object.hasOwn(record, 'skipped_devtools')
    ? record['skipped_devtools']
    : undefined
  if (skippedDevtools !== undefined && !isNonNegativeSafeInt(skippedDevtools)) return undefined
  if (!Object.hasOwn(record, 'entries') || !Array.isArray(record['entries'])) return undefined
  const entries: RawInspectedWebContents[] = []
  for (const item of record['entries']) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const row = item as Record<string, unknown>
    const prefs = Object.hasOwn(row, 'web_preferences') ? row['web_preferences'] : undefined
    const webContentsId = Object.hasOwn(row, 'web_contents_id') ? row['web_contents_id'] : undefined
    const windowId = Object.hasOwn(row, 'window_id') ? row['window_id'] : undefined
    const type = Object.hasOwn(row, 'type') ? row['type'] : undefined
    const title = Object.hasOwn(row, 'title') ? row['title'] : undefined
    const url = Object.hasOwn(row, 'url') ? row['url'] : undefined
    const available = Object.hasOwn(row, 'available') ? row['available'] : undefined
    if (
      !isNonNegativeSafeInt(webContentsId) ||
      (windowId !== undefined && !isNonNegativeSafeInt(windowId)) ||
      typeof type !== 'string' ||
      typeof title !== 'string' ||
      typeof url !== 'string' ||
      typeof available !== 'boolean' ||
      typeof prefs !== 'object' ||
      prefs === null ||
      Array.isArray(prefs)
    ) {
      return undefined
    }
    const p = prefs as Record<string, unknown>
    const nodeIntegration = readOwnNullableBool(p, 'nodeIntegration')
    const contextIsolation = readOwnNullableBool(p, 'contextIsolation')
    const sandbox = readOwnNullableBool(p, 'sandbox')
    const webSecurity = readOwnNullableBool(p, 'webSecurity')
    const nodeIntegrationInWorker = readOwnNullableBool(p, 'nodeIntegrationInWorker')
    const nodeIntegrationInSubFrames = readOwnNullableBool(p, 'nodeIntegrationInSubFrames')
    const allowRunningInsecureContent = readOwnNullableBool(p, 'allowRunningInsecureContent')
    const experimentalFeatures = readOwnNullableBool(p, 'experimentalFeatures')
    const webviewTag = readOwnNullableBool(p, 'webviewTag')
    const navigateOnDragDrop = readOwnNullableBool(p, 'navigateOnDragDrop')
    if (
      nodeIntegration === undefined ||
      contextIsolation === undefined ||
      sandbox === undefined ||
      webSecurity === undefined ||
      nodeIntegrationInWorker === undefined ||
      nodeIntegrationInSubFrames === undefined ||
      allowRunningInsecureContent === undefined ||
      experimentalFeatures === undefined ||
      webviewTag === undefined ||
      navigateOnDragDrop === undefined
    ) {
      return undefined
    }
    entries.push({
      web_contents_id: webContentsId,
      ...(windowId !== undefined ? { window_id: windowId } : {}),
      type,
      title,
      url,
      available,
      web_preferences: available
        ? {
            nodeIntegration,
            contextIsolation,
            sandbox,
            webSecurity,
            nodeIntegrationInWorker,
            nodeIntegrationInSubFrames,
            allowRunningInsecureContent,
            experimentalFeatures,
            webviewTag,
            navigateOnDragDrop,
          }
        : createNullWebPreferences(),
    })
  }
  return {
    ok: true,
    skipped_devtools: skippedDevtools ?? 0,
    entries,
  }
}
