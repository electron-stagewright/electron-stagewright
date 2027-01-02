# electron-forge-vite — Electron Forge (Vite) starter

A minimal Electron app laid out like an Electron Forge + Vite project, bundled into:

- `.vite/build/main.js` — ESM main process (`package.json` `"main": ".vite/build/main.js"`)
- `.vite/build/preload.cjs` — CommonJS preload bundle compatible with `sandbox: true`
- `.vite/renderer/main_window/index.html` — Vite-built renderer with relative `./` asset URLs

When Electron Stagewright runs with `--app-root` pointing at this directory, `electron_launch({})`
auto-detects `.vite/build/main.js` without needing a hard-coded path.

## Build and run

From the repository root:

```sh
pnpm install
pnpm build
pnpm --filter @electron-stagewright/example-electron-forge-vite build
pnpm --filter @electron-stagewright/example-electron-forge-vite scenario
```

## Verify with the Stagewright CLI (`exec`)

After building the starter:

```sh
node packages/core/dist/cli.js exec examples/electron-forge-vite/verify.exec.json \
  --app-root "$PWD/examples/electron-forge-vite"
```

## `.mcp.json` configuration

Drop a `.mcp.json` in your Forge project root (replace `<abs-path>` with your project path):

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

Then build once (`npm run build` in this starter, or `electron-forge start` / `electron-forge package`
in a standalone Forge Vite repo so `.vite/build/main.js` exists) and ask your agent to call:

```json
electron_launch { "waitForSelector": "#message" }
```

## Wiring a standalone Electron Forge (Vite) project

In a full `@electron-forge/plugin-vite` app, keep `"main": ".vite/build/main.js"` in `package.json`,
pass `--app-root` to Stagewright, and run your Forge Vite build step before launching. For live
Vite dev-server workflows, start Forge with `--remote-debugging-port=9222` and connect with
`electron_attach({ "port": 9222 })`.
