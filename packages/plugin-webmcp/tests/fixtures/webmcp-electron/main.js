import { createServer } from 'node:http'

import { BrowserWindow, app } from 'electron'

let fixtureServer

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
}

const REGISTER_HELPER = `
function registerWebMcpTool(def) {
  if (document.modelContext && typeof document.modelContext.registerTool === 'function') {
    document.modelContext.registerTool({
      name: def.name,
      title: def.title,
      description: def.description,
      inputSchema: def.inputSchema,
      annotations: def.annotations,
      execute: def.execute,
    });
    return true;
  }
  if (window.toolManager && typeof window.toolManager.registerTool === 'function') {
    window.toolManager.registerTool({
      name: def.name,
      naturalLanguageProperties: { title: def.title, description: def.description },
      inputSchema: def.inputSchema,
      annotations: def.annotations,
      execute: def.execute,
    });
    return true;
  }
  return false;
}
`

const HOST_HTML = `<!doctype html>
<html>
  <head><title>WebMCP Host</title></head>
  <body>
    <main>
      <h1>WebMCP Invoice App</h1>
      <div id="invoice-status">No invoices yet</div>
      <div id="shared-status">Host shared idle</div>
      <div id="slow-status">Slow action idle</div>
    </main>
    <iframe id="child-frame" src="/child.html"></iframe>
    <script>
      ${REGISTER_HELPER}
      let invoiceCount = 0;
      let lastInvoice = null;
      try {
        registerWebMcpTool({
          name: 'create_invoice',
          title: 'Create invoice',
          description: 'Create an invoice and update the page status.',
          inputSchema: {
            type: 'object',
            properties: {
              customer: { type: 'string' },
              amount: { type: 'number' },
            },
            required: ['customer', 'amount'],
            additionalProperties: false,
          },
          annotations: { readOnlyHint: false },
          execute: async (input) => {
            invoiceCount += 1;
            lastInvoice = { id: 'inv-' + invoiceCount, customer: input.customer, amount: input.amount };
            document.querySelector('#invoice-status').textContent =
              'Invoice created for ' + input.customer + ': $' + input.amount;
            return lastInvoice;
          },
        });
        registerWebMcpTool({
          name: 'get_invoice_summary',
          title: 'Get invoice summary',
          description: 'Return count and last invoice created.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: true },
          execute: async () => ({ count: invoiceCount, lastInvoice }),
        });
        registerWebMcpTool({
          name: 'shared_action',
          title: 'Host shared action',
          description: 'Shared tool registered in the parent document.',
          inputSchema: {
            type: 'object',
            properties: { tag: { type: 'string' } },
            required: ['tag'],
            additionalProperties: false,
          },
          annotations: { readOnlyHint: false },
          execute: async (input) => {
            document.querySelector('#shared-status').textContent = 'Host handled ' + input.tag;
            return { owner: 'host', tag: input.tag };
          },
        });
        registerWebMcpTool({
          name: 'slow_action',
          title: 'Slow action',
          description: 'Update the page after a delay unless the call was cancelled.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: false },
          execute: (_input, options) =>
            new Promise((resolve) => {
              const finish = (status) => {
                clearTimeout(timer);
                document.querySelector('#slow-status').textContent = status;
                resolve(status);
              };
              const timer = setTimeout(() => finish('Slow action applied'), 5000);
              options?.signal?.addEventListener('abort', () => finish('Slow action cancelled'));
            }),
        });
        registerWebMcpTool({
          name: 'replace_abort_controller',
          title: 'Replace AbortController',
          description: 'Replace AbortController and drop listener options, as page patches do.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: false },
          execute: async () => {
            window.AbortController = class {
              signal = { aborted: false, addEventListener() {} };
              abort() {}
            };
            const add = EventTarget.prototype.addEventListener;
            EventTarget.prototype.addEventListener = function (type, listener, options) {
              return add.call(this, type, listener, options?.capture === true);
            };
            return 'replaced';
          },
        });
      } catch (err) {
        document.querySelector('#invoice-status').textContent = 'Registration error: ' + String(err);
      }
    </script>
  </body>
</html>`

const CHILD_HTML = `<!doctype html>
<html>
  <head><title>WebMCP Child Frame</title></head>
  <body>
    <main>
      <h2>Child Frame</h2>
      <div id="child-shared-status">Child shared idle</div>
    </main>
    <script>
      ${REGISTER_HELPER}
      try {
        registerWebMcpTool({
          name: 'shared_action',
          title: 'Child shared action',
          description: 'Shared tool registered in the same-origin child iframe.',
          inputSchema: {
            type: 'object',
            properties: { tag: { type: 'string' } },
            required: ['tag'],
            additionalProperties: false,
          },
          annotations: { readOnlyHint: false },
          execute: async (input) => {
            document.querySelector('#child-shared-status').textContent = 'Child handled ' + input.tag;
            return { owner: 'child', tag: input.tag };
          },
        });
      } catch (err) {
        document.querySelector('#child-shared-status').textContent = 'Registration error: ' + String(err);
      }
    </script>
  </body>
</html>`

void app.whenReady().then(async () => {
  fixtureServer = createServer((request, response) => {
    const port = fixtureServer.address().port
    const host = request.headers.host ?? `127.0.0.1:${port}`
    const pathname = new URL(request.url ?? '/', `http://${host}`).pathname
    const page =
      pathname === '/host.html' ? HOST_HTML : pathname === '/child.html' ? CHILD_HTML : undefined
    response.writeHead(page === undefined ? 404 : 200, {
      'content-type': 'text/html; charset=utf-8',
    })
    response.end(page ?? 'missing')
  })
  await listen(fixtureServer)
  const port = fixtureServer.address().port
  const window = new BrowserWindow({ width: 640, height: 480, show: true })
  await window.loadURL(`http://127.0.0.1:${port}/host.html`)
})

app.on('before-quit', () => {
  fixtureServer?.closeAllConnections?.()
  fixtureServer?.close()
})

app.on('window-all-closed', () => {
  fixtureServer?.closeAllConnections?.()
  fixtureServer?.close()
  app.quit()
})
