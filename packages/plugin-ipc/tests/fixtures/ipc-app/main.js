// Minimal Electron main process for the gated IPC smoke. Registers a single ipcMain.handle
// channel BEFORE the plugin instruments — so the smoke exercises re-wrapping an already-registered
// handler (the trickiest path) plus invoke + capture. Also handles deep links (`open-url` /
// `second-instance`) and exposes `open-external` for real-Electron `ipc_main_stub` verification.
import { BrowserWindow, app, ipcMain, shell } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixtureDir = dirname(fileURLToPath(import.meta.url))
let mainWin = null

// Request-response channel the smoke captures + invokes.
ipcMain.handle('ping', async (_event, payload) => ({ pong: payload ?? null }))
ipcMain.handle('open-external', async (_event, url) => {
  await shell.openExternal(url)
  return { opened: url }
})

function reportDeepLink(url) {
  if (!mainWin || mainWin.isDestroyed()) return
  void mainWin.webContents.executeJavaScript(
    `document.getElementById('deep-link').textContent = ${JSON.stringify(url)}`,
  )
}

app.on('open-url', (event, url) => {
  event.preventDefault()
  reportDeepLink(url)
})

app.on('second-instance', (_event, argv) => {
  const url = argv.find((a) => typeof a === 'string' && a.includes('://'))
  if (url) reportDeepLink(url)
})

void app.whenReady().then(() => {
  mainWin = new BrowserWindow({
    width: 400,
    height: 300,
    show: true,
    webPreferences: { contextIsolation: true },
  })
  void mainWin.loadFile(join(fixtureDir, 'index.html'))
})

app.on('window-all-closed', () => {
  app.quit()
})
