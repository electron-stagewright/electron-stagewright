import type { BrowserWindow, BrowserWindowConstructorOptions, Session } from 'electron'
import { describe, expectTypeOf, it } from 'vite-plus/test'

import type { SessionLike, StorageWindowOptions, WindowFactory } from '../src/index.js'

describe('structural Electron types', () => {
  it("accept Electron's own BrowserWindow and Session", () => {
    expectTypeOf<typeof BrowserWindow>().toExtend<WindowFactory>()
    expectTypeOf<Session>().toExtend<SessionLike>()
    expectTypeOf<
      StorageWindowOptions & { webPreferences?: { session?: Session } }
    >().toExtend<BrowserWindowConstructorOptions>()
  })
})
