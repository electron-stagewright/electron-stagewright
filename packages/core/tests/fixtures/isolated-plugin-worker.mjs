/**
 * Real worker_threads fixture used by `isolated-plugin.test.ts` to verify
 * `createIsolatedPlugin` over `@electron-stagewright/host-supervisor`'s worker transport.
 */
import { serveHost } from '../../../host-supervisor/dist/index.js'

const OPERATIONS = ['setup', 'callTool', 'onSessionEnding', 'onSessionEnd', 'teardown']

let prefix = ''
const endingSessions = []
const endedSessions = []

serveHost({
  operations: OPERATIONS,
  start(payload) {
    if (payload && typeof payload === 'object' && typeof payload.prefix === 'string') {
      prefix = payload.prefix
    }
    return {
      async setup(config) {
        if (config && typeof config === 'object' && typeof config.prefix === 'string') {
          prefix = config.prefix
        }
      },
      async callTool(request, ctx) {
        if (request.tool === 'echo') {
          const text = typeof request.args?.text === 'string' ? request.args.text : ''
          return {
            ok: true,
            data: {
              echoed: `${prefix}${text}`,
              endingSessions: [...endingSessions],
              endedSessions: [...endedSessions],
            },
          }
        }
        if (request.tool === 'hang') {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 10_000)
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                reject(new Error('aborted inside worker'))
              },
              { once: true },
            )
          })
          return { ok: true, data: { done: true } }
        }
        if (request.tool === 'crash') {
          process.exit(42)
        }
        return { ok: false, code: 'NOT_IMPLEMENTED', message: `Unknown tool ${request.tool}` }
      },
      async onSessionEnding(event) {
        endingSessions.push(event.sessionId)
      },
      async onSessionEnd(event) {
        endedSessions.push(event.sessionId)
      },
      async teardown() {
        endingSessions.length = 0
        endedSessions.length = 0
      },
    }
  },
})
