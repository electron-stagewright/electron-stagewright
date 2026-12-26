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
  readonly method: MainStubMethod
  readonly args: readonly unknown[]
  readonly ts: number
  readonly rejected?: boolean
}

/** Allowed ops accepted by {@link MAIN_STUB_BODY}. */
export type MainStubOp = 'set' | 'calls' | 'clear'

/** Compile-time verified `"module.method"` key for {@link MAIN_STUB_ALLOWLIST}. */
type MainStubKey = {
  [M in MainStubModule]: `${M}.${MainStubMethod<M>}`
}[MainStubModule]

const ASYNC_METHODS = [
  'shell.openExternal',
  'shell.openPath',
  'shell.trashItem',
  'dialog.showOpenDialog',
  'dialog.showSaveDialog',
  'dialog.showMessageBox',
] as const satisfies readonly MainStubKey[]

const PROPERTY_METHODS = ['app.isPackaged'] as const satisfies readonly MainStubKey[]

const PROTOTYPE_METHODS = ['Notification.show'] as const satisfies readonly MainStubKey[]

/** Return true when `mod` is an own key of {@link MAIN_STUB_ALLOWLIST}. */
export function isAllowedMainStubModule(mod: string): mod is MainStubModule {
  return Object.prototype.hasOwnProperty.call(MAIN_STUB_ALLOWLIST, mod)
}

/** Return true when `(mod, method)` is in the closed {@link MAIN_STUB_ALLOWLIST}. */
export function isAllowedMainStubTarget(mod: string, method: string): boolean {
  if (!isAllowedMainStubModule(mod)) return false
  return (MAIN_STUB_ALLOWLIST[mod] as readonly string[]).includes(method)
}

function redactUrlQueryParams(value: string, keys: ReadonlySet<string>): string {
  if (!value.includes('?') && !value.includes('#')) return value
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return value
  }
  let changed = false
  for (const key of [...parsed.searchParams.keys()]) {
    if (keys.has(key)) {
      parsed.searchParams.set(key, '[redacted]')
      changed = true
    }
  }
  // OAuth implicit flows carry tokens in the fragment (`#access_token=...`).
  if (parsed.hash.length > 1) {
    const fragment = new URLSearchParams(parsed.hash.slice(1))
    let fragmentChanged = false
    for (const key of [...fragment.keys()]) {
      if (keys.has(key)) {
        fragment.set(key, '[redacted]')
        fragmentChanged = true
      }
    }
    if (fragmentChanged) {
      parsed.hash = fragment.toString()
      changed = true
    }
  }
  return changed ? parsed.toString() : value
}

/** Redact configured sensitive keys from recorded stub arguments (and URL query params on shell.openExternal). */
export function redactMainStubCalls(
  calls: readonly MainStubCall[],
  redactKeys: readonly string[],
): MainStubCall[] {
  if (redactKeys.length === 0) return [...calls]
  const keys = new Set(redactKeys)
  return calls.map((call) => ({
    ...call,
    args: call.args.map((a) => {
      if (call.module === 'shell' && call.method === 'openExternal' && typeof a === 'string') {
        return redactUrlQueryParams(a, keys)
      }
      return redactValue(a, keys)
    }),
  }))
}

/**
 * Self-contained main-process body evaluated via `session.evaluate('main', MAIN_STUB_BODY, arg)`.
 * State in `globalThis.__swMainStubs` is scoped by `arg.owner`, so `calls` and `clear` only see the
 * caller's stubs. A wrapper restores the descriptor it replaced only while it is still on top; under a
 * foreign wrapper (e.g. the native file-dialog hook) it turns into a passthrough instead.
 */
export const MAIN_STUB_BODY = `
'use strict';
const E = electronApp;
const g = globalThis;
const op = arg && arg.op;
const owner = arg && typeof arg.owner === 'string' && arg.owner.length > 0 ? arg.owner : 'default';
const ALLOW = ${JSON.stringify(MAIN_STUB_ALLOWLIST)};
const ASYNC_KEYS = ${JSON.stringify(ASYNC_METHODS)};
const PROP_KEYS = ${JSON.stringify(PROPERTY_METHODS)};
const PROTO_KEYS = ${JSON.stringify(PROTOTYPE_METHODS)};
const HARD_MAX_CALLS = 10000;
const MAX_SNAPSHOT_DEPTH = 8;
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const resolveMaxCalls = (n) =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 ? Math.min(n, HARD_MAX_CALLS) : 1000;

const isAllowed = (mod, method) => {
  if (typeof mod !== 'string' || typeof method !== 'string') return false;
  if (!hasOwn(ALLOW, mod)) return false;
  return ALLOW[mod].indexOf(method) >= 0;
};

const cloneResponse = (val) => {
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

const sanitizeForCdp = (val, seen, depth) => {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'string' || t === 'boolean') return val;
  if (t === 'number') return Number.isFinite(val) ? val : String(val);
  if (t === 'bigint') return val.toString() + 'n';
  if (t === 'symbol') return String(val);
  if (t === 'function') return '[Function]';
  if (depth >= MAX_SNAPSHOT_DEPTH) return '[MaxDepth]';
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
  if (val instanceof RegExp) return String(val);
  if (val instanceof Error) return { name: val.name, message: val.message };
  try {
    if (typeof val.getTitle === 'function') return '[BrowserWindow]';
  } catch {}
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      const arr = [];
      for (let i = 0; i < val.length; i += 1) {
        arr.push(sanitizeForCdp(val[i], seen, depth + 1));
      }
      return arr;
    }
    if (val instanceof Set) {
      const arr = [];
      for (const item of val) arr.push(sanitizeForCdp(item, seen, depth + 1));
      return arr;
    }
    if (val instanceof Map) {
      const obj = Object.create(null);
      for (const [k, v] of val.entries()) {
        obj[String(k)] = sanitizeForCdp(v, seen, depth + 1);
      }
      return obj;
    }
    if (ArrayBuffer.isView(val)) return '[TypedArray:' + val.byteLength + ']';
    const out = Object.create(null);
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      try {
        out[k] = sanitizeForCdp(val[k], seen, depth + 1);
      } catch {
        out[k] = '[unserialisable]';
      }
    }
    return out;
  } catch {
    return '[unserialisable]';
  } finally {
    seen.delete(val);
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
  return rawArgs.map((item) => sanitizeForCdp(item, new WeakSet(), 0));
};

const isOnTop = (entry) => {
  const desc = Object.getOwnPropertyDescriptor(entry.target, entry.prop);
  if (desc === undefined || entry.installedFn === null) return false;
  return entry.isProp ? desc.get === entry.installedFn : desc.value === entry.installedFn;
};

const restoreOne = (state, key) => {
  if (!state || !hasOwn(state.stubs, key)) return false;
  const entry = state.stubs[key];
  // Something wrapped our stub since install: leave it in place and pass through underneath it.
  if (!isOnTop(entry)) {
    entry.active = false;
    delete state.stubs[key];
    return true;
  }
  try {
    if (entry.hadOwn && entry.origDesc) {
      Object.defineProperty(entry.target, entry.prop, entry.origDesc);
    } else if (!entry.hadOwn) {
      delete entry.target[entry.prop];
    } else if (!entry.isProp) {
      entry.target[entry.prop] = entry.origValue;
    } else {
      return false;
    }
    entry.active = false;
    delete state.stubs[key];
    return true;
  } catch {
    if (entry.isProp) return false;
    try {
      entry.target[entry.prop] = entry.origValue;
      entry.active = false;
      delete state.stubs[key];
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
  if (!g.__swMainStubs) g.__swMainStubs = { owners: Object.create(null) };
  const owners = g.__swMainStubs.owners;
  if (!hasOwn(owners, owner)) {
    owners[owner] = {
      maxCalls: resolveMaxCalls(arg.maxCalls),
      droppedCalls: 0,
      stubs: Object.create(null),
      calls: [],
    };
  }
  const state = owners[owner];
  if (arg.maxCalls !== undefined) {
    state.maxCalls = resolveMaxCalls(arg.maxCalls);
    while (state.calls.length > state.maxCalls) {
      state.calls.shift();
      state.droppedCalls += 1;
    }
  }
  const existing = hasOwn(state.stubs, key) ? state.stubs[key] : null;
  const config = {
    response: arg.response,
    hasReject: !!arg.hasReject,
    rejectWith: typeof arg.rejectWith === 'string' && arg.rejectWith.length > 0 ? arg.rejectWith : 'Stubbed error',
    once: !!arg.once,
  };
  if (existing && isOnTop(existing)) {
    Object.assign(existing, config);
    return { ok: true, stubbed: key, module: mod, method };
  }

  // Wrap whatever sits there now, so a foreign wrapper over an older stub of ours stays in the chain.
  const origDesc = Object.getOwnPropertyDescriptor(target, method);
  const origValue = target[method];
  const entry = Object.assign(
    { target, prop: method, hadOwn: hasOwn(target, method), origDesc, origValue, isProp, isAsync },
    config,
    { active: true, installedFn: null },
  );
  if (existing) existing.active = false;
  state.stubs[key] = entry;

  const recordCall = (rawArgs, self, rejected) => {
    while (state.calls.length >= state.maxCalls) {
      state.calls.shift();
      state.droppedCalls += 1;
    }
    const rec = {
      module: mod,
      method,
      args: snapshotArgs(mod, method, rawArgs, self),
      ts: Date.now(),
    };
    if (rejected) rec.rejected = true;
    state.calls.push(rec);
  };

  try {
    if (isProp) {
      const getter = function () {
        if (!entry.active) {
          return origDesc && typeof origDesc.get === 'function' ? origDesc.get.call(this) : origValue;
        }
        recordCall([], this, entry.hasReject);
        const reject = entry.hasReject;
        const rejectMsg = entry.rejectWith;
        const val = cloneResponse(entry.response);
        if (entry.once) restoreOne(state, key);
        if (reject) throw new Error(rejectMsg);
        return val;
      };
      Object.defineProperty(target, method, {
        configurable: true,
        enumerable: origDesc ? origDesc.enumerable : true,
        get: getter,
      });
      entry.installedFn = getter;
    } else {
      const wrapper = function (...callArgs) {
        if (!entry.active) {
          return typeof origValue === 'function' ? origValue.apply(this, callArgs) : undefined;
        }
        recordCall(callArgs, this, entry.hasReject);
        const reject = entry.hasReject;
        const rejectMsg = entry.rejectWith;
        const val = entry.response === undefined ? undefined : cloneResponse(entry.response);
        if (entry.once) restoreOne(state, key);
        if (reject) {
          if (entry.isAsync) return Promise.reject(new Error(rejectMsg));
          throw new Error(rejectMsg);
        }
        if (entry.isAsync) return Promise.resolve(val);
        return val;
      };
      Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        enumerable: origDesc ? origDesc.enumerable : true,
        value: wrapper,
      });
      entry.installedFn = wrapper;
    }
  } catch (err) {
    entry.active = false;
    if (existing) {
      existing.active = true;
      state.stubs[key] = existing;
    } else {
      delete state.stubs[key];
    }
    return {
      ok: false,
      error: 'Could not stub ' + key + ': ' + String((err && err.message) || err),
    };
  }
  return { ok: true, stubbed: key, module: mod, method };
}

const all = g.__swMainStubs;
const state = all && all.owners && hasOwn(all.owners, owner) ? all.owners[owner] : null;

if (op === 'calls') {
  if (!state) return { ok: true, calls: [], activeStubs: [], droppedCalls: 0 };
  const filtered = state.calls.filter((c) => {
    if (arg.module && c.module !== arg.module) return false;
    if (arg.method && c.method !== arg.method) return false;
    return true;
  });
  return {
    ok: true,
    calls: filtered,
    activeStubs: Object.keys(state.stubs),
    droppedCalls: state.droppedCalls || 0,
  };
}

if (op === 'clear') {
  if (!arg.module && arg.method) {
    return { ok: false, error: 'clear with method requires module' };
  }
  if (!state) return { ok: true, restored: [], activeStubs: [], callsCleared: 0 };
  const keys = Object.keys(state.stubs).filter((k) => {
    if (arg.module && arg.method) return k === arg.module + '.' + arg.method;
    if (arg.module) return k.indexOf(arg.module + '.') === 0;
    return true;
  });
  const restored = [];
  const failed = [];
  for (const k of keys) {
    if (restoreOne(state, k)) restored.push(k);
    else failed.push(k);
  }
  const activeStubs = Object.keys(state.stubs);
  let callsCleared = 0;
  if (!arg.module && !arg.method && activeStubs.length === 0) {
    callsCleared = state.calls.length;
    delete all.owners[owner];
    if (Object.keys(all.owners).length === 0) delete g.__swMainStubs;
  }
  if (failed.length > 0) {
    return {
      ok: false,
      error: 'Failed to restore stub(s): ' + failed.join(', '),
      restored,
      failed,
      activeStubs,
      callsCleared,
    };
  }
  return { ok: true, restored, activeStubs, callsCleared };
}

return { ok: false, error: 'unknown main_stub op: ' + String(op) };
`
