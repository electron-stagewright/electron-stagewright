import { BrowserWindow, app, ipcMain } from 'electron'
import { realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const rendererFilePath = join(here, '../renderer/index.html')

function normalizeFilePath(filePath) {
  let normalized
  try {
    normalized = realpathSync(filePath)
  } catch {
    normalized = resolve(filePath)
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function resolveLoopbackDevUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = new URL(raw)
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      parsed.username === '' &&
      parsed.password === ''
    ) {
      return parsed.toString()
    }
  } catch {
    // Ignore malformed URLs and fall back to the built renderer file.
  }
  return undefined
}

const devUrl = app.isPackaged
  ? undefined
  : resolveLoopbackDevUrl(process.env['ELECTRON_RENDERER_URL'])
const allowedDevOrigin = devUrl !== undefined ? new URL(devUrl).origin : undefined
const mode = devUrl !== undefined ? 'dev-server' : 'built'

function isAllowedRendererUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username !== '' || parsed.password !== '') return false
    if (allowedDevOrigin !== undefined) {
      return parsed.origin === allowedDevOrigin
    }
    if (parsed.protocol !== 'file:') return false
    return normalizeFilePath(fileURLToPath(parsed)) === normalizeFilePath(rendererFilePath)
  } catch {
    return false
  }
}

ipcMain.handle('app:ping', (event, label) => {
  if (!isAllowedRendererUrl(event.senderFrame?.url)) {
    throw new Error('Rejected IPC call from untrusted renderer frame')
  }
  return {
    reply: String(label ?? '').trim(),
    mode,
    layout: 'electron-vite',
  }
})

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 560,
    height: 420,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: join(here, '../preload/index.cjs'),
    },
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedRendererUrl(navigationUrl)) {
      event.preventDefault()
    }
  })

  if (devUrl !== undefined) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(rendererFilePath)
  }
})

app.on('window-all-closed', () => {
  app.quit()
})
