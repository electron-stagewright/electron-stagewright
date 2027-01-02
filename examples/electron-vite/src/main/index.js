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

const devUrl = resolveLoopbackDevUrl(process.env['ELECTRON_RENDERER_URL'])
const mode = devUrl !== undefined ? 'dev-server' : 'built'

ipcMain.handle('app:ping', (_event, label) => ({
  reply: String(label ?? '').trim(),
  mode,
  layout: 'electron-vite',
}))

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 560,
    height: 420,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(here, '../preload/index.cjs'),
    },
  })

  if (devUrl !== undefined) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(here, '../renderer/index.html'))
  }
})

app.on('window-all-closed', () => {
  app.quit()
})
