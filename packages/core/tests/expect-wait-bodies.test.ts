import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import { WALK_GENERATION_GLOBAL } from '../src/snapshot/resolve-target.js'
import {
  buildExpectCountBody,
  buildExpectTextBody,
  buildExpectUrlBody,
} from '../src/tools/expect/body.js'
import { buildWaitForEventBody, buildWaitForStateBody } from '../src/tools/wait/body.js'

function createEnv(html: string, url = 'https://app.test/home') {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    runScripts: 'outside-only',
    url,
  })
  const run = (body: string, arg: unknown): Promise<Record<string, unknown>> =>
    (
      dom.window.eval(`(async (arg) => {\n${body}\n})`) as (
        a: unknown,
      ) => Promise<Record<string, unknown>>
    )(arg)
  return { dom, run }
}

describe('expect and wait renderer poll bodies', () => {
  it('buildExpectTextBody reads text, value, attribute, missAsError, invalid_selector, and walkGeneration', async () => {
    const { dom, run } = createEnv('<h1 id="t">Hello</h1><input id="i" value="abc" data-code="42">')
    const body = buildExpectTextBody()

    await expect(
      run(body, {
        selector: '#t',
        source: 'text',
        match: { kind: 'equals', value: 'Hello' },
        timeoutMs: 0,
      }),
    ).resolves.toEqual({ satisfied: true, actual: 'Hello' })

    await expect(
      run(body, {
        selector: '#i',
        source: 'value',
        match: { kind: 'equals', value: 'abc' },
        timeoutMs: 0,
      }),
    ).resolves.toEqual({ satisfied: true, actual: 'abc' })

    await expect(
      run(body, {
        selector: '#i',
        source: 'attribute',
        attribute: 'data-code',
        match: { kind: 'equals', value: '42' },
        timeoutMs: 0,
      }),
    ).resolves.toEqual({ satisfied: true, actual: '42' })

    await expect(
      run(body, {
        selector: '#missing',
        source: 'text',
        missAsError: true,
        match: { kind: 'equals', value: 'x' },
        timeoutMs: 0,
      }),
    ).resolves.toEqual({ satisfied: false, missing_target: true })

    await expect(
      run(body, {
        selector: ':not(',
        source: 'text',
        match: { kind: 'equals', value: 'x' },
        timeoutMs: 0,
      }),
    ).resolves.toMatchObject({ satisfied: false, invalid_selector: true })

    ;(dom.window as unknown as Record<string, unknown>)[WALK_GENERATION_GLOBAL] = 2
    await expect(
      run(body, {
        selector: '#t',
        source: 'text',
        walkGeneration: 1,
        match: { kind: 'equals', value: 'Hello' },
        timeoutMs: 0,
      }),
    ).resolves.toEqual({ satisfied: false, generation_changed: true })
  })

  it('buildExpectCountBody handles visibility filtering and malformed selectors', async () => {
    const { dom, run } = createEnv(
      '<div class="item">1</div><div class="item" style="visibility:hidden">2</div>',
    )
    const items = dom.window.document.querySelectorAll('.item')
    for (const el of items) {
      el.getClientRects = () => [{ width: 10, height: 10 }] as unknown as DOMRectList
    }
    const body = buildExpectCountBody()

    await expect(
      run(body, { selector: '.item', match: { equals: 2 }, timeoutMs: 0 }),
    ).resolves.toEqual({ satisfied: true, actual: 2 })

    await expect(
      run(body, { selector: '.item', visible: true, match: { equals: 1 }, timeoutMs: 0 }),
    ).resolves.toEqual({ satisfied: true, actual: 1 })

    await expect(
      run(body, { selector: ':not(', match: { equals: 1 }, timeoutMs: 0 }),
    ).resolves.toMatchObject({ satisfied: false, invalid_selector: true })
  })

  it('buildExpectUrlBody matches and times out against location.href', async () => {
    const { run } = createEnv('', 'https://app.test/settings?tab=sync')
    const body = buildExpectUrlBody()
    await expect(
      run(body, { match: { kind: 'contains', value: '/settings' }, timeoutMs: 0 }),
    ).resolves.toEqual({ satisfied: true, actual: 'https://app.test/settings?tab=sync' })
    await expect(
      run(body, { match: { kind: 'contains', value: '/login' }, timeoutMs: 0 }),
    ).resolves.toEqual({ satisfied: false, actual: 'https://app.test/settings?tab=sync' })
  })

  it('buildWaitForEventBody resolves on event, handles missing/invalid selector, and cleans up on timeout', async () => {
    const { dom, run } = createEnv('<button id="go">Go</button>')
    const body = buildWaitForEventBody()

    await expect(
      run(body, { selector: '#absent', eventName: 'click', timeoutMs: 10 }),
    ).resolves.toEqual({ satisfied: false, missing_target: true })

    await expect(
      run(body, { selector: ':not(', eventName: 'click', timeoutMs: 10 }),
    ).resolves.toMatchObject({ satisfied: false, invalid_selector: true })

    const waitClick = run(body, { selector: '#go', eventName: 'custom-ready', timeoutMs: 200 })
    const btn = dom.window.document.getElementById('go')
    btn?.dispatchEvent(new dom.window.Event('custom-ready'))
    await expect(waitClick).resolves.toEqual({ satisfied: true, event: 'custom-ready' })

    await expect(run(body, { selector: '#go', eventName: 'never', timeoutMs: 5 })).resolves.toEqual(
      { satisfied: false, event: 'never' },
    )
  })

  it('buildWaitForStateBody synthesizes enabled and reports invalid_selector or last state', async () => {
    const fakeBundle = `
      globalThis.__stagewrightProbe = ({ selector }) => {
        if (selector === '[bad') return { found: false, invalid_selector: true, error: 'bad selector' };
        if (selector === '#missing') return { found: false };
        return { found: true, state: { visible: true, disabled: false, checked: false } };
      };
    `
    const { run } = createEnv('')
    const body = buildWaitForStateBody(fakeBundle)

    await expect(
      run(body, { selector: '#ok', want: { visible: true, enabled: true }, timeoutMs: 0 }),
    ).resolves.toEqual({
      satisfied: true,
      state: { visible: true, disabled: false, checked: false, enabled: true },
    })

    await expect(
      run(body, { selector: '#ok', want: { checked: true }, timeoutMs: 0 }),
    ).resolves.toEqual({
      satisfied: false,
      state: { visible: true, disabled: false, checked: false, enabled: true },
    })

    await expect(
      run(body, { selector: '[bad', want: { visible: true }, timeoutMs: 0 }),
    ).resolves.toMatchObject({ satisfied: false, invalid_selector: true })
  })
})
