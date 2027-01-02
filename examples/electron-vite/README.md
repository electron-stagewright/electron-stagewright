# electron-vite — `electron-vite` starter

A minimal Electron app laid out like an `electron-vite` project, bundled into:

- `out/main/index.js` — ESM main process (`package.json` `"main": "./out/main/index.js"`)
- `out/preload/index.cjs` — CommonJS preload bundle compatible with `sandbox: true`
- `out/renderer/index.html` — Vite-built renderer with relative `./` asset URLs

It demonstrates both recommended Electron Stagewright workflows:

1. **Build-then-launch** — pass `--app-root` and call `electron_launch({})` so Stagewright
   auto-detects `out/main/index.js`.
2. **Attach-to-dev-server** — run Electron against `ELECTRON_RENDERER_URL` with
   `--remote-debugging-port=<port>` and connect with `electron_attach`.

## Build and run

From the repository root:

```sh
pnpm install
pnpm build
pnpm --filter @electron-stagewright/example-electron-vite build
pnpm --filter @electron-stagewright/example-electron-vite scenario
```

`scenario.ts` runs both the build-then-launch flow and the attach-to-dev-server flow in sequence
and cleans up the Vite dev server and Electron child process on exit.

## Verify with the Stagewright CLI (`exec`)

After building the starter:

```sh
node packages/core/dist/cli.js exec examples/electron-vite/verify.exec.json \
  --app-root "$PWD/examples/electron-vite"
```

## `.mcp.json` configuration

Drop a `.mcp.json` in your `electron-vite` project root (replace `<abs-path>` with your project
path):

```json
{
  "mcpServers": {
    "electron-stagewright": {
      "command": "npx",
      "args": ["-y", "@electron-stagewright/core", "--app-root", "<abs-path>"]
    }
  }
}
```

### Build-then-launch

Build your app (`electron-vite build` in a standalone repo, or `npm run build` here) and ask your
agent to call:

```json
electron_launch { "waitForSelector": "#label" }
```

### Attach-to-dev-server

Start your dev app with a loopback remote debugging port:

```sh
electron-vite dev -- --remote-debugging-port=9222
```

Then ask your agent to attach and wait for the Vite renderer to settle:

```json
electron_attach { "port": 9222 }
electron_wait_for_selector { "selector": "#ping", "timeoutMs": 15000 }
```

Use `electron_detach` when you want to disconnect without stopping the dev server.
