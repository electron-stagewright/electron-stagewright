// Electron fixture that opens a BrowserWindow without navigating yet, then loads
// its page after a brief startup delay (simulating reading configuration first).
// Exercises Playwright 1.64.1+ handling of unnavigated startup windows.
import { BrowserWindow, app } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixtureDir = dirname(fileURLToPath(import.meta.url))

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 480,
    height: 320,
    show: true,
    webPreferences: { contextIsolation: true },
  })
  setTimeout(() => {
    if (!win.isDestroyed()) void win.loadFile(join(fixtureDir, 'index.html'))
  }, 400)
})

app.on('window-all-closed', () => {
  app.quit()
})
