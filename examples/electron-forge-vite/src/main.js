import { BrowserWindow, app, ipcMain } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function resolveLoopbackDevUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = new URL(raw)
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return parsed.toString()
    }
  } catch {
    // Ignore malformed URLs and fall back to the built renderer file.
  }
  return undefined
}

ipcMain.handle('forge:echo', (_event, message) => ({
  echoed: String(message ?? '').trim(),
  layout: 'electron-forge-vite',
}))

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 560,
    height: 420,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(here, 'preload.cjs'),
    },
  })

  const devUrl = resolveLoopbackDevUrl(process.env['MAIN_WINDOW_VITE_DEV_SERVER_URL'])
  if (devUrl !== undefined) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(here, '../renderer/main_window/index.html'))
  }
})

app.on('window-all-closed', () => {
  app.quit()
})
