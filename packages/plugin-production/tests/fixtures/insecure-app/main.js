// Minimal intentionally insecure Electron fixture for the gated real-Electron webPreferences test.
import { BrowserWindow, app } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixtureDir = dirname(fileURLToPath(import.meta.url))

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 400,
    height: 300,
    show: true,
    title: 'Insecure fixture',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      nodeIntegrationInWorker: true,
      nodeIntegrationInSubFrames: true,
      // Omit allowRunningInsecureContent so Electron's webSecurity: false coupling sets it to true.
      experimentalFeatures: true,
      webviewTag: true,
      navigateOnDragDrop: true,
    },
  })
  void win.loadFile(join(fixtureDir, 'index.html'))
})

app.on('window-all-closed', () => {
  app.quit()
})
