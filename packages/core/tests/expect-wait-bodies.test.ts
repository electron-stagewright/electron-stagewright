import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import { buildExpectCountBody, buildExpectTextBody } from '../src/tools/expect/body.js'
import { buildWaitForEventBody, buildWaitForStateBody } from '../src/tools/wait/body.js'

/** Run a production poll body in a real DOM; the default budget of 0 polls exactly once. */
function page(html: string) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only' })
  const run = (body: string, arg: object): Promise<Record<string, unknown>> =>
    (
      window.eval(`(async (arg) => {\n${body}\n})`) as (
        arg: object,
      ) => Promise<Record<string, unknown>>
    )({ timeoutMs: 0, ...arg })
  return { window, run }
}

describe('expect and wait poll bodies', () => {
  it('reports an absent target as missing instead of a value mismatch', async () => {
    const { run } = page('')
    const match = { kind: 'equals', value: 'x' }
    expect(
      await run(buildExpectTextBody(), { selector: '#absent', missAsError: true, match }),
    ).toEqual({ satisfied: false, missing_target: true })
    expect(await run(buildWaitForEventBody(), { selector: '#absent', eventName: 'click' })).toEqual(
      { satisfied: false, missing_target: true },
    )
  })

  it.each([
    ['count', buildExpectCountBody()],
    ['event', buildWaitForEventBody()],
  ])('reports a malformed selector from the %s body', async (_name, body) => {
    const { run } = page('')
    expect(await run(body, { selector: ':not(', eventName: 'click', match: {} })).toMatchObject({
      satisfied: false,
      invalid_selector: true,
    })
  })

  it('counts only the elements with the requested visibility', async () => {
    const { window, run } = page('<p>a</p><p>b</p><p style="visibility:hidden">c</p>')
    window.Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList
    const count = (visible?: boolean) =>
      run(buildExpectCountBody(), { selector: 'p', visible, match: { equals: -1 } })
    expect(await count()).toMatchObject({ actual: 3 })
    expect(await count(true)).toMatchObject({ actual: 2 })
    expect(await count(false)).toMatchObject({ actual: 1 })
  })

  it('removes the event listener once the wait times out', async () => {
    const { window, run } = page('')
    const active = new Set<unknown>()
    window.document.addEventListener = (_type: string, listener: unknown) =>
      void active.add(listener)
    window.document.removeEventListener = (_type: string, listener: unknown) =>
      void active.delete(listener)
    const waiting = run(buildWaitForEventBody(), { eventName: 'ready' })
    expect(active.size).toBe(1)
    expect(await waiting).toEqual({ satisfied: false, event: 'ready' })
    expect(active.size).toBe(0)
  })

  it('derives enabled, returns the last state on timeout, and passes selector errors through', async () => {
    const { run } = page('')
    const wait = (probe: object, want: object) =>
      run(
        buildWaitForStateBody(`globalThis.__stagewrightProbe = () => (${JSON.stringify(probe)})`),
        { selector: '#x', want },
      )
    const probe = { found: true, state: { disabled: false, checked: false } }
    const state = { disabled: false, checked: false, enabled: true }
    expect(await wait(probe, { enabled: true })).toEqual({ satisfied: true, state })
    expect(await wait(probe, { checked: true })).toEqual({ satisfied: false, state })
    expect(
      await wait({ found: false, invalid_selector: true, error: 'bad' }, { enabled: true }),
    ).toEqual({ satisfied: false, invalid_selector: true, error: 'bad' })
  })
})
