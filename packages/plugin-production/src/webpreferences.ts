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

/** Security-relevant effective `webPreferences` read from one `webContents`. */
export interface WebPreferencesSnapshot {
  readonly nodeIntegration: boolean | null
  readonly contextIsolation: boolean | null
  readonly sandbox: boolean | null
  readonly webSecurity: boolean | null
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
export interface RawWebPreferencesInspection {
  readonly ok: boolean
  readonly error?: string
  readonly skipped_devtools?: number
  readonly entries?: readonly RawInspectedWebContents[]
}

/** One security violation on a live `BrowserWindow` or `webContents`. */
export interface WebPreferencesFinding {
  readonly web_contents_id: number
  readonly window_id?: number
  readonly setting:
    'nodeIntegration' | 'contextIsolation' | 'sandbox' | 'webSecurity' | 'webPreferences'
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

const boolOrNull = (value) => (typeof value === 'boolean' ? value : null);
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
  if (raw.startsWith('data:')) {
    const comma = raw.indexOf(',');
    return comma === -1 ? 'data:' : raw.slice(0, Math.min(comma, 48)) + ',...';
  }
  const q = raw.indexOf('?');
  const h = raw.indexOf('#');
  const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return cut === -1 ? raw : raw.slice(0, cut);
};

const windowMetaByWcId = new Map();
const allWebContents = [];
const seenWcIds = new Set();

if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) continue;
    const wc = win.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) continue;
    const wcId = typeof wc.id === 'number' ? wc.id : -1;
    if (wcId >= 0) {
      windowMetaByWcId.set(wcId, {
        windowId: typeof win.id === 'number' ? win.id : undefined,
        title: safeString(() => win.getTitle()),
      });
      if (!seenWcIds.has(wcId)) {
        seenWcIds.add(wcId);
        allWebContents.push(wc);
      }
    }
  }
}

if (webContentsMod && typeof webContentsMod.getAllWebContents === 'function') {
  for (const wc of webContentsMod.getAllWebContents()) {
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) continue;
    const wcId = typeof wc.id === 'number' ? wc.id : -1;
    if (wcId >= 0 && !seenWcIds.has(wcId)) {
      seenWcIds.add(wcId);
      allWebContents.push(wc);
    }
  }
}

let skippedDevtools = 0;
const entries = [];
for (const wc of allWebContents) {
  const type = safeString(() => (typeof wc.getType === 'function' ? wc.getType() : 'unknown')) || 'unknown';
  const rawUrl = safeString(() => (typeof wc.getURL === 'function' ? wc.getURL() : ''));
  if (type === 'devtools' || rawUrl.startsWith('devtools://')) {
    skippedDevtools += 1;
    continue;
  }
  const wcId = typeof wc.id === 'number' ? wc.id : -1;
  const meta = windowMetaByWcId.get(wcId);
  const title = (meta && meta.title) || safeString(() => (typeof wc.getTitle === 'function' ? wc.getTitle() : ''));
  let prefs = null;
  if (typeof wc.getLastWebPreferences === 'function') {
    try {
      const candidate = wc.getLastWebPreferences();
      if (candidate && typeof candidate === 'object') prefs = candidate;
    } catch {
      prefs = null;
    }
  }
  const available = prefs !== null;
  entries.push({
    web_contents_id: wcId,
    ...(meta && typeof meta.windowId === 'number' ? { window_id: meta.windowId } : {}),
    type,
    title,
    url: sanitizeUrl(rawUrl),
    available,
    web_preferences: {
      nodeIntegration: available ? boolOrNull(prefs.nodeIntegration) : null,
      contextIsolation: available ? boolOrNull(prefs.contextIsolation) : null,
      sandbox: available ? boolOrNull(prefs.sandbox) : null,
      webSecurity: available ? boolOrNull(prefs.webSecurity) : null,
    },
  });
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
  webPreferences:
    'webContents.getLastWebPreferences() was unavailable for this renderer; verify BrowserWindow webPreferences explicitly.',
} as const

/** Evaluate collected per-webContents `webPreferences` against Electron security defaults. */
export function evaluateWebPreferencesInspection(
  raw: RawWebPreferencesInspection,
  options: WebPreferencesEvaluationOptions = {},
): WebPreferencesEvaluation {
  const excluded = new Set(options.excludeWindowIds ?? [])
  const allowWebSecurityFalse = options.allowWebSecurityFalse === true
  const entries = raw.entries ?? []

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
      if (prefs.nodeIntegration === true) {
        windowFindings.push({
          ...base,
          setting: 'nodeIntegration',
          actual: true,
          expected: false,
          recommendation: RECOMMENDATIONS.nodeIntegration,
        })
      }
      if (prefs.contextIsolation === false) {
        windowFindings.push({
          ...base,
          setting: 'contextIsolation',
          actual: false,
          expected: true,
          recommendation: RECOMMENDATIONS.contextIsolation,
        })
      }
      if (prefs.sandbox === false) {
        windowFindings.push({
          ...base,
          setting: 'sandbox',
          actual: false,
          expected: true,
          recommendation: RECOMMENDATIONS.sandbox,
        })
      }
      if (!allowWebSecurityFalse && prefs.webSecurity === false) {
        windowFindings.push({
          ...base,
          setting: 'webSecurity',
          actual: false,
          expected: true,
          recommendation: RECOMMENDATIONS.webSecurity,
        })
      }
    }

    for (const finding of windowFindings) {
      allFindings.push(finding)
      recommendationSet.add(finding.recommendation)
    }

    windows.push({
      ...base,
      type: clip(entry.type),
      title: clip(entry.title),
      url: clip(entry.url),
      secure: windowFindings.length === 0,
      available: entry.available,
      web_preferences: entry.web_preferences,
      findings: windowFindings,
    })
  }

  const insecureCount = windows.filter((window) => !window.secure).length
  return {
    passed: allFindings.length === 0,
    checked_count: windows.length,
    insecure_count: insecureCount,
    excluded_count: excludedCount,
    skipped_devtools: raw.skipped_devtools ?? 0,
    windows,
    findings: allFindings,
    recommendations: [...recommendationSet],
  }
}

/** Validate the untrusted shape returned from main-process evaluation. */
export function parseRawWebPreferencesInspection(
  value: unknown,
): RawWebPreferencesInspection | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record['ok'] !== 'boolean') return undefined
  if (!record['ok']) {
    return {
      ok: false,
      ...(typeof record['error'] === 'string' ? { error: record['error'] } : {}),
    }
  }
  if (!Array.isArray(record['entries'])) return undefined
  const entries: RawInspectedWebContents[] = []
  for (const item of record['entries']) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const row = item as Record<string, unknown>
    const prefs = row['web_preferences']
    if (
      typeof row['web_contents_id'] !== 'number' ||
      typeof row['type'] !== 'string' ||
      typeof row['title'] !== 'string' ||
      typeof row['url'] !== 'string' ||
      typeof row['available'] !== 'boolean' ||
      typeof prefs !== 'object' ||
      prefs === null ||
      Array.isArray(prefs)
    ) {
      return undefined
    }
    const p = prefs as Record<string, unknown>
    const nullableBool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
    entries.push({
      web_contents_id: row['web_contents_id'],
      ...(typeof row['window_id'] === 'number' ? { window_id: row['window_id'] } : {}),
      type: row['type'],
      title: row['title'],
      url: row['url'],
      available: row['available'],
      web_preferences: {
        nodeIntegration: nullableBool(p['nodeIntegration']),
        contextIsolation: nullableBool(p['contextIsolation']),
        sandbox: nullableBool(p['sandbox']),
        webSecurity: nullableBool(p['webSecurity']),
      },
    })
  }
  return {
    ok: true,
    skipped_devtools:
      typeof record['skipped_devtools'] === 'number' ? record['skipped_devtools'] : 0,
    entries,
  }
}
