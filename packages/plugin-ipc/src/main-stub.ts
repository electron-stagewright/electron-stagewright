/**
 * Controlled main-process module stubbing for `@electron-stagewright/plugin-ipc`.
 *
 * Replaces methods on a strict, closed allowlist of Electron main-process APIs
 * (`shell`, `dialog`, `app`, `Notification`) for the duration of a session,
 * records every invocation, and restores the original descriptors on `clear` or
 * session end (`electron_stop`, `electron_detach`, server close).
 *
 * The allowlist is enforced both on the server side (before any main-process
 * round-trip) and inside {@link MAIN_STUB_BODY} itself as defense-in-depth, so
 * this surface can never be used to patch arbitrary Node or Electron APIs.
 *
 * @module
 */

import { redactValue } from './instrument.js'

/**
 * Closed allowlist of Electron main-process modules and methods eligible for
 * `ipc_main_stub`. Kept narrow by design so stubbing cannot become arbitrary eval.
 */
export const MAIN_STUB_ALLOWLIST = {
  shell: ['openExternal', 'openPath', 'showItemInFolder', 'beep', 'trashItem'],
  dialog: [
    'showOpenDialog',
    'showOpenDialogSync',
    'showSaveDialog',
    'showSaveDialogSync',
    'showMessageBox',
    'showMessageBoxSync',
    'showErrorBox',
  ],
  app: ['getPath', 'getVersion', 'getName', 'isPackaged', 'getLocale'],
  Notification: ['isSupported', 'show'],
} as const

/** One allowlisted Electron main-process module name. */
export type MainStubModule = keyof typeof MAIN_STUB_ALLOWLIST

/** One allowlisted method/property name for module `M`. */
export type MainStubMethod<M extends MainStubModule = MainStubModule> =
  (typeof MAIN_STUB_ALLOWLIST)[M][number]

/** One recorded invocation of a stubbed main-process API. */
export interface MainStubCall {
  readonly module: MainStubModule
  readonly method: string
  readonly args: readonly unknown[]
  readonly ts: number
  readonly rejected?: boolean
}

/** Allowed ops accepted by {@link MAIN_STUB_BODY}. */
export type MainStubOp = 'set' | 'calls' | 'clear'

const ASYNC_METHODS: readonly string[] = [
  'shell.openExternal',
  'shell.openPath',
  'shell.trashItem',
  'dialog.showOpenDialog',
  'dialog.showSaveDialog',
  'dialog.showMessageBox',
]

const PROPERTY_METHODS: readonly string[] = ['app.isPackaged']

const PROTOTYPE_METHODS: readonly string[] = ['Notification.show']

/** Return true when `mod` is an own key of {@link MAIN_STUB_ALLOWLIST}. */
export function isAllowedMainStubModule(mod: string): mod is MainStubModule {
  return Object.prototype.hasOwnProperty.call(MAIN_STUB_ALLOWLIST, mod)
}

/** Return true when `(mod, method)` is in the closed {@link MAIN_STUB_ALLOWLIST}. */
export function isAllowedMainStubTarget(mod: string, method: string): mod is MainStubModule {
  if (!isAllowedMainStubModule(mod)) return false
  return (MAIN_STUB_ALLOWLIST[mod] as readonly string[]).includes(method)
}

/** Redact configured sensitive keys from recorded stub arguments before returning them. */
export function redactMainStubCalls(
  calls: readonly MainStubCall[],
  redactKeys: readonly string[],
): MainStubCall[] {
  if (redactKeys.length === 0) return [...calls]
  const keys = new Set(redactKeys)
  return calls.map((call) => ({ ...call, args: call.args.map((a) => redactValue(a, keys)) }))
}

/**
 * Self-contained main-process body evaluated via `session.evaluate('main', MAIN_STUB_BODY, arg)`.
 * Manages `globalThis.__swMainStubs` cleanly, preserves original property descriptors across
 * repeated stubs, handles async/sync methods, `app.isPackaged` getter, and `Notification.prototype.show`,
 * and restores every original descriptor on `clear`.
 */
export const MAIN_STUB_BODY = `
const E = electronApp;
const g = globalThis;
const op = arg && arg.op;
const ALLOW = ${JSON.stringify(MAIN_STUB_ALLOWLIST)};
const ASYNC_KEYS = ${JSON.stringify(ASYNC_METHODS)};
const PROP_KEYS = ${JSON.stringify(PROPERTY_METHODS)};
const PROTO_KEYS = ${JSON.stringify(PROTOTYPE_METHODS)};
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const isAllowed = (mod, method) => {
  if (typeof mod !== 'string' || typeof method !== 'string') return false;
  if (!hasOwn(ALLOW, mod)) return false;
  return ALLOW[mod].indexOf(method) >= 0;
};

const cloneSafe = (val) => {
  try {
    return structuredClone(val);
  } catch {
    try {
      return JSON.parse(JSON.stringify(val));
    } catch {
      return '[unserialisable]';
    }
  }
};

const snapshotArgs = (mod, method, rawArgs, self) => {
  if (mod === 'Notification' && method === 'show') {
    const info = {};
    if (self && typeof self === 'object') {
      if (typeof self.title === 'string') info.title = self.title;
      if (typeof self.body === 'string') info.body = self.body;
      if (typeof self.subtitle === 'string') info.subtitle = self.subtitle;
      if (typeof self.silent === 'boolean') info.silent = self.silent;
      if (typeof self.urgency === 'string') info.urgency = self.urgency;
    }
    return [info];
  }
  return rawArgs.map((item) => {
    if (item && typeof item === 'object' && typeof item.getTitle === 'function') {
      return '[BrowserWindow]';
    }
    return cloneSafe(item);
  });
};

const restoreOne = (state, key) => {
  if (!state || !hasOwn(state.stubs, key)) return false;
  const entry = state.stubs[key];
  delete state.stubs[key];
  try {
    if (entry.hadOwn && entry.origDesc) {
      Object.defineProperty(entry.target, entry.prop, entry.origDesc);
    } else if (!entry.hadOwn) {
      delete entry.target[entry.prop];
    } else {
      entry.target[entry.prop] = entry.origValue;
    }
    return true;
  } catch {
    try {
      entry.target[entry.prop] = entry.origValue;
      return true;
    } catch {
      return false;
    }
  }
};

if (op === 'set') {
  const mod = arg.module;
  const method = arg.method;
  if (!isAllowed(mod, method)) {
    return { ok: false, error: 'Disallowed main_stub target: ' + String(mod) + '.' + String(method) };
  }
  if (!E) return { ok: false, error: 'electron module unavailable in this main process' };
  const key = mod + '.' + method;
  const isProto = PROTO_KEYS.indexOf(key) >= 0;
  const isProp = PROP_KEYS.indexOf(key) >= 0;
  const isAsync = ASYNC_KEYS.indexOf(key) >= 0;
  const modObj = E[mod];
  const target = isProto ? (modObj && modObj.prototype) : modObj;
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
    return { ok: false, error: 'Module unavailable in main process: ' + mod };
  }
  if (!g.__swMainStubs) {
    g.__swMainStubs = {
      maxCalls: arg.maxCalls > 0 ? arg.maxCalls : 1000,
      stubs: Object.create(null),
      calls: [],
    };
  }
  const state = g.__swMainStubs;
  const existing = hasOwn(state.stubs, key) ? state.stubs[key] : null;
  const hadOwn = existing ? existing.hadOwn : hasOwn(target, method);
  const origDesc = existing ? existing.origDesc : Object.getOwnPropertyDescriptor(target, method);
  const origValue = existing ? existing.origValue : target[method];

  const entry = {
    target,
    prop: method,
    hadOwn,
    origDesc,
    origValue,
    isProp,
    isAsync,
    response: arg.response,
    hasReject: !!arg.hasReject,
    rejectWith: typeof arg.rejectWith === 'string' ? arg.rejectWith : 'Stubbed error',
    once: !!arg.once,
  };
  state.stubs[key] = entry;

  const recordCall = (rawArgs, self, rejected) => {
    if (state.calls.length >= state.maxCalls) return;
    const rec = {
      module: mod,
      method,
      args: snapshotArgs(mod, method, rawArgs, self),
      ts: Date.now(),
    };
    if (rejected) rec.rejected = true;
    state.calls.push(rec);
  };

  if (!existing) {
    try {
      if (isProp) {
        Object.defineProperty(target, method, {
          configurable: true,
          enumerable: origDesc ? origDesc.enumerable : true,
          get() {
            const current = hasOwn(state.stubs, key) ? state.stubs[key] : null;
            if (!current) {
              return origDesc && typeof origDesc.get === 'function'
                ? origDesc.get.call(this)
                : origValue;
            }
            recordCall([], this, current.hasReject);
            const shouldRestore = current.once;
            const reject = current.hasReject;
            const rejectMsg = current.rejectWith;
            const val = cloneSafe(current.response);
            if (shouldRestore) restoreOne(state, key);
            if (reject) throw new Error(rejectMsg);
            return val;
          },
        });
      } else {
        const wrapper = function (...callArgs) {
          const current = hasOwn(state.stubs, key) ? state.stubs[key] : null;
          if (!current) {
            return typeof origValue === 'function' ? origValue.apply(this, callArgs) : undefined;
          }
          recordCall(callArgs, this, current.hasReject);
          const shouldRestore = current.once;
          const reject = current.hasReject;
          const rejectMsg = current.rejectWith;
          const val = current.response === undefined ? undefined : cloneSafe(current.response);
          if (shouldRestore) restoreOne(state, key);
          if (reject) {
            if (current.isAsync) return Promise.reject(new Error(rejectMsg));
            throw new Error(rejectMsg);
          }
          if (current.isAsync) return Promise.resolve(val);
          return val;
        };
        Object.defineProperty(target, method, {
          configurable: true,
          writable: true,
          enumerable: origDesc ? origDesc.enumerable : true,
          value: wrapper,
        });
      }
    } catch (err) {
      delete state.stubs[key];
      return {
        ok: false,
        error: 'Could not stub ' + key + ': ' + String((err && err.message) || err),
      };
    }
  }
  return { ok: true, stubbed: key, module: mod, method };
}

const state = g.__swMainStubs;

if (op === 'calls') {
  if (!state) return { ok: true, calls: [], activeStubs: [] };
  const filtered = state.calls.filter((c) => {
    if (arg.module && c.module !== arg.module) return false;
    if (arg.method && c.method !== arg.method) return false;
    return true;
  });
  return { ok: true, calls: filtered, activeStubs: Object.keys(state.stubs) };
}

if (op === 'clear') {
  if (!state) return { ok: true, restored: [], activeStubs: [], callsCleared: 0 };
  const keys = Object.keys(state.stubs).filter((k) => {
    if (arg.module && arg.method) return k === arg.module + '.' + arg.method;
    if (arg.module) return k.indexOf(arg.module + '.') === 0;
    return true;
  });
  const restored = [];
  for (const k of keys) {
    if (restoreOne(state, k)) restored.push(k);
  }
  const activeStubs = Object.keys(state.stubs);
  let callsCleared = 0;
  if (!arg.module && !arg.method && activeStubs.length === 0) {
    callsCleared = state.calls.length;
    delete g.__swMainStubs;
  }
  return { ok: true, restored, activeStubs, callsCleared };
}

return { ok: false, error: 'unknown main_stub op: ' + String(op) };
`
