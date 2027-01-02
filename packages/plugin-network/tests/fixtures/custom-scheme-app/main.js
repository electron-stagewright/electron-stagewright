// Minimal Electron main process serving a page from a privileged custom scheme (app://),
// used by the gated network smoke to verify cross-origin CORS + preflight parity between
// Playwright launch and CDP attach. Quits when the window closes.
import { BrowserWindow, app, protocol } from 'electron'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
])

void app.whenReady().then(() => {
  protocol.handle(
    'app',
    () =>
      new Response('<!doctype html><html><body><h1 id="ready">custom-scheme</h1></body></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
  )
  const win = new BrowserWindow({
    width: 400,
    height: 300,
    show: true,
    webPreferences: { contextIsolation: true },
  })
  void win.loadURL('app://stagewright-test/index.html')
})

app.on('window-all-closed', () => {
  app.quit()
})
