# @electron-stagewright/plugin-storage

Read, seed, and assert an Electron app's **storage** under agent-driven testing (ADR-018, built on the
ADR-004 plugin contract). Seed a cookie before a flow ("skip the login screen"), assert a cookie or a
`localStorage` value after one ("the cart survived a reload"), read/set/remove a single
`localStorage` / `sessionStorage` key, or read and write **IndexedDB** records.

This plugin is **hybrid** — three families with different trust postures:

- **No-eval seam tools** (`storage_cookies`, `storage_kv`, `storage_snapshot`) ride a dedicated
  **transport seam** (Playwright's `BrowserContext` / the CDP `Storage`, `Network`, and `DOMStorage`
  domains), not eval, so they do **not** require `--allow-eval`. Cookies and per-key Web Storage
  (`localStorage` / `sessionStorage`) work on both the Playwright launch transport and a CDP attach
  session; the `localStorage` half of the snapshot covers every visited origin on Playwright and the
  active origin on CDP (see _Scope_).
- **IndexedDB tools** (`storage_idb_read`, `storage_idb_write`) read and write records in **existing**
  databases / object stores. They run renderer JavaScript, so they are renderer-eval gated
  (`--allow-eval=renderer`). They operate on existing schemas only (they never create or upgrade a
  database/store) and refuse a missing one with `storage.NOT_FOUND`.

## Load it

```sh
node packages/core/dist/cli.js --plugin @electron-stagewright/plugin-storage
```

Programmatically:

```js
import { createServer } from '@electron-stagewright/core'
import storagePlugin from '@electron-stagewright/plugin-storage'

const server = await createServer({ plugins: [storagePlugin] })
```

### Configuration

Via `pluginConfigs.storage`:

- **`revealValues`** (boolean, default `false`) — return cookie **values** verbatim instead of redacting
  them. Off by default because a cookie value can be an auth token (see _Security_).
- **`redactValues`** (boolean, default `false`) — redact **IndexedDB** record values (replace with
  `[redacted]`) in read results. Off by default (IndexedDB values are app state); turn it on if the app
  keeps secrets in IndexedDB.

```js
const server = await createServer({
  plugins: [storagePlugin],
  pluginConfigs: { storage: { revealValues: true, redactValues: true } },
})
```

## Tools

The loader namespaces each tool under the plugin name `storage`:

- **`storage_cookies`** `{ action?, name?, value?, url?, domain?, path?, expires?, httpOnly?, secure?, sameSite?, sessionId? }` — inspect or mutate browser cookies (no eval):
  - `action: "list"` (default) — list cookies optionally filtered by `url` / `name`. Cookie **values are redacted by default**. Returns `{ count, cookies }`.
  - `action: "set"` — add or overwrite a cookie (`name`, `value`, and `url` or `domain` required). `expires` is epoch seconds. Returns `{ set }`.
  - `action: "clear"` — clear all cookies, or those matching `url` and/or `name`. Returns `{ cleared }`.
- **`storage_kv`** `{ scope, action, key?, keys?, value?, sessionId? }` — read or mutate `localStorage` (`scope: "local"`) or `sessionStorage` (`scope: "session"`) through the CDP `DOMStorage` seam (no eval). Values are returned verbatim and every result includes the active page `origin`:
  - `action: "get"` — read one `key` (`value: null` when absent) or multiple `keys` in one round-trip.
  - `action: "set"` — set `key` to string `value`.
  - `action: "remove"` — delete `key` (idempotent).
  - `action: "keys"` — list all keys in the scope.
  - `action: "clear"` — clear the scope for the active origin.
- **`storage_snapshot`** `{ sessionId? }` — return a point-in-time storage snapshot: every cookie
  (values redacted by default) plus each visited origin's `localStorage`. Returns `{ cookies, origins }`.

### IndexedDB (renderer-eval gated, existing databases/stores only)

These require `--allow-eval=renderer` (or bare `--allow-eval`) and the `supportsRendererEval`
capability. They operate on **existing** databases and object stores — they never create or upgrade
a schema (a missing one is `storage.NOT_FOUND`). Record values are returned verbatim (set
`redactValues` to mask them); structured-clone values that are not JSON come back as a typed
placeholder (`{ __type, byteLength? }`; `BigInt`, `Map`, and `Set` also carry their contents, except a `BigInt`
over 4096 bits).

- **`storage_idb_read`** `{ action, database?, store?, key?, index?, range?, limit?, sessionId? }`:
  - `action: "schema"` — omit `database` to list databases; pass `database` to list its object stores.
  - `action: "get"` — read one record by `key`, a `range`, or all records (bounded by `limit`, default 1000).
  - `action: "keys"` — list primary keys (no values), bounded by `limit`, default 1000.
  - One `get` or `keys` returns at most 8 MiB. Past `limit` or that size it returns what it read with
    `truncated: true`; a first record or key over that size is `storage.ACCESS_FAILED`.
  - `action: "count"` — count records in `store` (optionally filtered by `index` / `range`).
- **`storage_idb_write`** `{ action, database, store, key?, value?, sessionId? }`:
  - `action: "set"` — put a record (`value` required; `key` optional for in-line/autoIncrement stores).
  - `action: "delete"` — delete a record by `key` (idempotent).
  - `action: "clear"` — clear all records in `store` (idempotent).

Error codes: `storage.UNSUPPORTED`, `storage.EVAL_REQUIRED`, `storage.ACCESS_FAILED`,
`storage.NOT_FOUND`. Invalid action/argument combinations are core `BAD_ARGUMENT`.

## Security

A cookie **value can carry a secret** (a session token, an auth cookie), so on every read path
(`storage_cookies`, `storage_snapshot`) cookie values are replaced with `[redacted]` before they reach
the agent. Set `revealValues: true` to opt out when you genuinely need the value (e.g. asserting it).
Cookie **names**, domains, paths, and flags are never redacted — only the value.

**`localStorage` values are NOT redacted.** The `storage_snapshot` `origins` carry each origin's
`localStorage` verbatim — they are app state, and redacting them wholesale would defeat the snapshot's
purpose (asserting a persisted value). If your app keeps secrets (a JWT, an auth token) in `localStorage`
rather than a cookie, treat the snapshot output as sensitive. Only cookie **values** are redacted.

The write path (`storage_cookies` with `action: "set"`) is not a secret surface: it uses the agent's own value, so it is
never redacted. Writing **modifies app state** (seeding a cookie changes what the app sees on its next
request), bounded by the transport's `canAccessStorage` capability and the operator's choice to load the
plugin. The cookie, snapshot and per-key Web Storage tools run **no app JavaScript** (they ride the
transport's storage seam), so they are not `--allow-eval` gated. Writing Web Storage modifies app state
the same way seeding a cookie does.

**The IndexedDB tools DO run renderer JavaScript** and are therefore renderer-eval gated: they register
only under `--allow-eval=renderer` (or bare `--allow-eval`) and re-assert that grant at the tool boundary
(`storage.EVAL_REQUIRED`). The agent supplies the operation and the key/value as **data**, never code —
the renderer body is a fixed source string. Web Storage and IndexedDB **values are returned verbatim** by
default: they are app state, and redacting them would
defeat the read tools' assert-a-persisted-value purpose — the same asymmetry the snapshot documents.
Treat the output as sensitive if the app stores tokens there; for IndexedDB, the `redactValues` config
masks record values when you do not need them.

## Scope and limitations

- **Cookies + the storage snapshot, no eval.** Cookie CRUD and the snapshot are served by the transport's
  storage seam (Playwright's `BrowserContext`, the CDP `Storage` / `Network` domains), so no app JS runs.
- **Per-key `localStorage` / `sessionStorage`, no eval.** Get/set/remove, key listing, and clear for
  both Web Storage areas go through the CDP `DOMStorage` domain for the active surface's origin (the
  default Playwright launch transport and a CDP attach session both qualify; the injector does not).
  They work on `file://` apps too.
- **IndexedDB, renderer-eval gated, existing schemas only.** `storage_idb_*` read/write records in
  databases and object stores that already exist; they never create or upgrade a schema (a version
  change would mutate the app's own data model), so a missing database/store is `storage.NOT_FOUND`.
  Values cross the wire as JSON: `Date` becomes an ISO string, and binary/circular values become a typed
  placeholder rather than failing the read.
- **CDP snapshot covers the active origin.** On a CDP attach session, cookies are full; the
  `localStorage` half of the snapshot covers the active page's origin (Playwright's covers every
  visited origin). Use the Playwright launch transport for a multi-origin `localStorage` snapshot.
- **Per-session target.** Each running app session accesses its own browser-context storage, keyed by the
  unique session id. Cookie, snapshot and per-key Web Storage tools require `canAccessStorage`;
  IndexedDB tools require `supportsRendererEval` plus the renderer-eval grant. Unsupported transports return
  `storage.UNSUPPORTED`.
