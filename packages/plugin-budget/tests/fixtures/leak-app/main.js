// Minimal Electron app for real-Electron heap-snapshot leak checks.
import { BrowserWindow, app, ipcMain } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixtureDir = dirname(fileURLToPath(import.meta.url))
const leakedWindows = []
const activeFixedWindows = new Set()

function openAndCloseChild(retain) {
  return new Promise((resolve) => {
    const child = new BrowserWindow({
      width: 200,
      height: 150,
      show: false,
      webPreferences: {
        contextIsolation: true,
        backgroundThrottling: false,
      },
    })
    if (retain) {
      leakedWindows.push(child)
    } else {
      activeFixedWindows.add(child)
    }
    child.once('closed', () => {
      activeFixedWindows.delete(child)
      resolve(true)
    })
    child.close()
  })
}

ipcMain.handle('leak:open-close-window', () => openAndCloseChild(true))
ipcMain.handle('fixed:open-close-window', () => openAndCloseChild(false))

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 420,
    height: 320,
    show: true,
    webPreferences: {
      contextIsolation: true,
      preload: join(fixtureDir, 'preload.cjs'),
      backgroundThrottling: false,
    },
  })
  void win.loadFile(join(fixtureDir, 'index.html'))
})

app.on('window-all-closed', () => {
  app.quit()
})
