import { createServer } from 'node:http'

import { BrowserWindow, app } from 'electron'

let workbenchServer
let extensionServer
const retainedWindows = []

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const addr = server.address()
      resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
    })
  })
}

function closeServers() {
  for (const server of [workbenchServer, extensionServer]) {
    if (server !== undefined) {
      server.closeAllConnections?.()
      server.close()
    }
  }
  workbenchServer = undefined
  extensionServer = undefined
}

app
  .whenReady()
  .then(async () => {
    let workbenchPort = 0
    let extensionPort = 0

    // Separate loopback server on a second port guarantees cross-origin OOPiF isolation
    // without depending on IPv6 `localhost` DNS fallback across macOS/Linux/Windows.
    extensionServer = createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', `http://127.0.0.1:${extensionPort}`).pathname
      if (pathname !== '/ext-preview.html') {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('not found')
        return
      }
      // Static nonces are scoped to this fixture to test strict CSP enforcement without unsafe-inline.
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          "default-src 'none'; script-src 'nonce-sw-f1'; style-src 'nonce-sw-f1'",
      })
      response.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Extension Preview</title>
  </head>
  <body>
    <h2>Extension Preview</h2>
    <p id="preview-state">Preview Ready</p>
    <p id="preview-csp-breach">blocked</p>
    <button id="preview-refresh" type="button">Refresh Preview</button>
    <script>document.getElementById('preview-csp-breach').textContent = 'BREACHED';</script>
    <script nonce="sw-f1">
      document.getElementById('preview-refresh').addEventListener('click', () => {
        document.getElementById('preview-state').textContent = 'Preview Updated';
      });
    </script>
  </body>
</html>`)
    })

    workbenchServer = createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', `http://127.0.0.1:${workbenchPort}`).pathname
      const routes = {
        '/workbench.html': {
          csp: [
            "default-src 'none'",
            "script-src 'nonce-sw-wb'",
            "style-src 'nonce-sw-wb'",
            `frame-src http://127.0.0.1:${extensionPort}`,
          ].join('; '),
          html: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Extension Host Workbench</title>
    <style nonce="sw-wb">
      body { font-family: system-ui, sans-serif; margin: 12px; display: grid; gap: 10px; }
      #code-editor { border: 1px solid #666; padding: 8px; min-height: 28px; font-family: monospace; }
      .surfaces { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
      webview, iframe { width: 100%; height: 180px; border: 1px solid #999; }
    </style>
  </head>
  <body>
    <header>
      <h1>Extension Host Workbench</h1>
      <p id="csp-breach">blocked</p>
      <p id="csp-violations">0</p>
      <p id="editcontext-support">checking</p>
    </header>
    <section aria-label="Editor">
      <div id="code-editor" tabindex="0" role="textbox" aria-label="Code editor">initial</div>
    </section>
    <section class="surfaces" aria-label="Extension surfaces">
      <webview id="wv-greeter" src="http://127.0.0.1:${workbenchPort}/webview-greeter.html" webpreferences="contextIsolation=yes,sandbox=yes"></webview>
      <webview id="wv-inspector" src="http://127.0.0.1:${workbenchPort}/webview-inspector.html" webpreferences="contextIsolation=yes,sandbox=yes"></webview>
      <iframe id="ext-preview" title="Extension Preview" src="http://127.0.0.1:${extensionPort}/ext-preview.html"></iframe>
    </section>
    <script nonce="sw-wb">
      let violations = 0;
      document.addEventListener('securitypolicyviolation', () => {
        violations += 1;
        document.getElementById('csp-violations').textContent = String(violations);
      });

      const editor = document.getElementById('code-editor');
      const support = document.getElementById('editcontext-support');
      if (typeof EditContext === 'function') {
        const editContext = new EditContext({ text: editor.textContent || '' });
        editor.editContext = editContext;
        support.textContent = 'editcontext-active';
        let selectionInitialized = false;
        const sync = () => {
          editor.textContent = editContext.text;
        };
        editContext.addEventListener('textupdate', sync);
        editor.addEventListener('focus', () => {
          // Only seed initial caret at end once so spurious Xvfb/OS refocus cannot clobber select-all.
          if (!selectionInitialized) {
            selectionInitialized = true;
            const len = editContext.text.length;
            editContext.updateSelection(len, len);
          }
        });
        editor.addEventListener('keydown', (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault();
            editContext.updateSelection(0, editContext.text.length);
            return;
          }
          if (event.key === 'Delete' || event.key === 'Backspace') {
            const start = Math.min(editContext.selectionStart, editContext.selectionEnd);
            const end = Math.max(editContext.selectionStart, editContext.selectionEnd);
            if (end > start) {
              event.preventDefault();
              editContext.updateText(start, end, '');
              editContext.updateSelection(start, start);
              sync();
            }
          }
        });
      } else {
        editor.setAttribute('contenteditable', 'true');
        support.textContent = 'contenteditable-fallback';
      }
    </script>
    <script>document.getElementById('csp-breach').textContent = 'BREACHED';</script>
  </body>
</html>`,
        },
        '/webview-greeter.html': {
          csp: "default-src 'none'; script-src 'nonce-sw-g1'; style-src 'nonce-sw-g1'",
          html: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Greeter Webview</title>
  </head>
  <body>
    <h2>Greeter</h2>
    <p id="greeter-state">Idle</p>
    <p id="greeter-csp-breach">blocked</p>
    <button id="greeter-run" type="button">Run Greeter</button>
    <script>document.getElementById('greeter-csp-breach').textContent = 'BREACHED';</script>
    <script nonce="sw-g1">
      document.getElementById('greeter-run').addEventListener('click', () => {
        document.getElementById('greeter-state').textContent = 'Greeter Active';
      });
    </script>
  </body>
</html>`,
        },
        '/webview-inspector.html': {
          csp: "default-src 'none'; script-src 'nonce-sw-g2'; style-src 'nonce-sw-g2'",
          html: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Inspector Webview</title>
  </head>
  <body>
    <h2>Inspector</h2>
    <p id="inspector-state">Waiting</p>
    <button id="inspector-scan" type="button">Run Scan</button>
    <script nonce="sw-g2">
      document.getElementById('inspector-scan').addEventListener('click', () => {
        document.getElementById('inspector-state').textContent = 'Scan Complete';
      });
    </script>
  </body>
</html>`,
        },
      }

      const route = routes[pathname]
      if (route === undefined) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('not found')
        return
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': route.csp,
      })
      response.end(route.html)
    })

    extensionPort = await listenLoopback(extensionServer)
    workbenchPort = await listenLoopback(workbenchServer)

    const main = new BrowserWindow({
      width: 960,
      height: 680,
      show: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        webviewTag: true,
        backgroundThrottling: false,
      },
    })
    retainedWindows.push(main)
    await main.loadURL(`http://127.0.0.1:${workbenchPort}/workbench.html`)
  })
  .catch((error) => {
    console.error(error)
    closeServers()
    app.exit(1)
  })

app.on('before-quit', closeServers)
app.on('window-all-closed', () => {
  closeServers()
  app.quit()
})
