/**
 * Main-process `will-prevent-unload` instrumentation bodies for {@link PlaywrightSession}.
 *
 * Electron resolves renderer `beforeunload` dialogs synchronously in the main process via
 * `webContents.emit('will-prevent-unload', event)` before Playwright/CDP can answer
 * `Page.handleJavaScriptDialog`. These self-contained bodies run via `onGlobalThis` with
 * `(electron, host, arg)` so Playwright sessions can both honor `beforeunload: 'accept'`
 * and observe the final unload outcome (including app-owned listeners).
 *
 * @module
 */

import type { DialogAction } from './types.js'

/** Global slot on the Electron main process `globalThis` holding `will-prevent-unload` state. */
export const BEFORE_UNLOAD_GLOBAL = '__stagewright_beforeUnload'

/** Argument passed to {@link BEFORE_UNLOAD_SYNC_BODY}. */
export interface BeforeUnloadSyncArg {
  readonly action: DialogAction
  readonly oneShot: boolean
  readonly generation: number
}

/** Argument passed to {@link BEFORE_UNLOAD_CONSUME_BODY}. */
export interface BeforeUnloadConsumeArg {
  readonly targetId?: string
  readonly url?: string
  readonly minAt?: number
}

/** Outcome returned by {@link BEFORE_UNLOAD_CONSUME_BODY} when a matching event is found. */
export interface BeforeUnloadConsumeResult {
  readonly allowed: boolean
  readonly requested: DialogAction
}

/**
 * Install (idempotently) `will-prevent-unload` listeners on every live and future `webContents`
 * and synchronize the policy when `arg.generation > state.generation`.
 */
export const BEFORE_UNLOAD_SYNC_BODY = `
if (
  !electron ||
  !electron.app ||
  typeof electron.app.on !== 'function' ||
  !electron.webContents ||
  typeof electron.webContents.getAllWebContents !== 'function'
) {
  return null;
}
const KEY = ${JSON.stringify(BEFORE_UNLOAD_GLOBAL)};
let state = host[KEY];
if (!state) {
  state = {
    action: 'dismiss',
    oneShot: false,
    generation: -1,
    seq: 0,
    events: [],
    attached: new WeakSet(),
    hookInstalled: false,
  };
  host[KEY] = state;
}
if (arg && typeof arg.generation === 'number' && arg.generation > state.generation) {
  state.action = arg.action === 'accept' ? 'accept' : 'dismiss';
  state.oneShot = arg.oneShot === true && state.action === 'accept';
  state.generation = arg.generation;
}
const attach = (wc) => {
  if (!wc || typeof wc.on !== 'function' || state.attached.has(wc)) return;
  state.attached.add(wc);
  wc.on('will-prevent-unload', (ev) => {
    const requested = state.action === 'accept' ? 'accept' : 'dismiss';
    if (requested === 'accept') {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (state.oneShot) {
        state.action = 'dismiss';
        state.oneShot = false;
      }
    }
    let url = '';
    try {
      if (typeof wc.getURL === 'function') url = String(wc.getURL() || '');
    } catch {
      // Closed webContents can throw on getURL().
    }
    const rec = {
      seq: ++state.seq,
      webContentsId: typeof wc.id === 'number' ? wc.id : undefined,
      allowed: Boolean(ev && ev.defaultPrevented === true),
      requested,
      url,
      at: Date.now(),
    };
    state.events.push(rec);
    if (state.events.length > 50) state.events.shift();
    // Observe app-owned listeners attached after ours once synchronous emit() finishes.
    queueMicrotask(() => {
      rec.allowed = Boolean(ev && ev.defaultPrevented === true);
    });
  });
};
const all = electron.webContents.getAllWebContents();
if (Array.isArray(all)) {
  for (const wc of all) attach(wc);
}
if (!state.hookInstalled) {
  state.hookInstalled = true;
  electron.app.on('web-contents-created', (_ev, wc) => attach(wc));
}
return { generation: state.generation, action: state.action };
`

/**
 * Consume the oldest matching `will-prevent-unload` record for one target without stealing
 * another window's event. Matches strictly by resolved `webContents.id` when `targetId`
 * resolves; otherwise falls back to URL match or a single remaining candidate.
 */
export const BEFORE_UNLOAD_CONSUME_BODY = `
const KEY = ${JSON.stringify(BEFORE_UNLOAD_GLOBAL)};
const state = host[KEY];
if (!state || !Array.isArray(state.events) || state.events.length === 0) return null;
const minAt = arg && typeof arg.minAt === 'number' ? arg.minAt : undefined;
const candidates = [];
for (let i = 0; i < state.events.length; i += 1) {
  const ev = state.events[i];
  if (minAt === undefined || ev.at >= minAt) candidates.push({ idx: i, ev });
}
if (candidates.length === 0) return null;
let targetWcId;
if (
  arg &&
  typeof arg.targetId === 'string' &&
  arg.targetId !== '' &&
  electron &&
  electron.webContents &&
  typeof electron.webContents.fromDevToolsTargetId === 'function'
) {
  try {
    const wc = electron.webContents.fromDevToolsTargetId(arg.targetId);
    if (wc && typeof wc.id === 'number') targetWcId = wc.id;
  } catch {
    // Target may already be detached.
  }
}
let matched;
if (targetWcId !== undefined) {
  matched = candidates.find((c) => c.ev.webContentsId === targetWcId);
  if (!matched) return null;
} else {
  const url = arg && typeof arg.url === 'string' ? arg.url : undefined;
  if (url !== undefined) {
    matched = candidates.find((c) => c.ev.url === url);
  }
  if (!matched && candidates.length === 1) {
    matched = candidates[0];
  }
  if (!matched) return null;
}
state.events.splice(matched.idx, 1);
return { allowed: matched.ev.allowed === true, requested: matched.ev.requested };
`
