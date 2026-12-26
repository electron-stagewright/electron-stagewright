import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import { computeAccessibleName } from '../src/snapshot/accname.js'
import { walkAccessibilityTree } from '../src/snapshot/walker.js'
import { STRING_MATCH_FN } from '../src/tools/expect/match.js'

describe('snapshot and matcher performance invariants', () => {
  it('batches all ref attribute writes after geometry reads in walkAccessibilityTree', () => {
    const dom = new JSDOM(
      '<!doctype html><body><button data-stagewright-ref="99">One</button><button>Two</button><input aria-label="Three"></body>',
    )
    const { document } = dom.window
    const ops: string[] = []

    for (const el of document.querySelectorAll('button, input')) {
      el.getBoundingClientRect = () => {
        ops.push('read')
        return {
          x: 10,
          y: 10,
          width: 80,
          height: 24,
          top: 10,
          left: 10,
          right: 90,
          bottom: 34,
          toJSON: () => ({}),
        }
      }
      const origSet = el.setAttribute.bind(el)
      el.setAttribute = (name: string, value: string) => {
        if (name === 'data-stagewright-ref') ops.push('write')
        return origSet(name, value)
      }
      const origRemove = el.removeAttribute.bind(el)
      el.removeAttribute = (name: string) => {
        if (name === 'data-stagewright-ref') ops.push('write')
        return origRemove(name)
      }
    }

    const snap = walkAccessibilityTree(document, { refAttribute: 'data-stagewright-ref' })
    expect(snap.entries).toHaveLength(3)
    const firstWrite = ops.indexOf('write')
    const lastRead = ops.lastIndexOf('read')
    expect(firstWrite).toBeGreaterThan(0)
    expect(lastRead).toBeLessThan(firstWrite)
  })

  it('bounds deeply nested non-role wrappers in computeAccessibleName', () => {
    const dom = new JSDOM('<!doctype html><body><button id="b"></button></body>')
    const { document } = dom.window
    const button = document.getElementById('b')
    expect(button).not.toBeNull()
    if (button === null) return

    let current: Element = button
    for (let i = 0; i < 40; i += 1) {
      const span = document.createElement('span')
      current.appendChild(span)
      current = span
    }
    current.textContent = 'too deep'

    expect(computeAccessibleName(button)).toBe('')
  })

  it('caches compiled RegExp in STRING_MATCH_FN and resets lastIndex on stateful flags', () => {
    const match = new Function(`${STRING_MATCH_FN}; return __swMatchString;`)() as (
      actual: unknown,
      matcher: { kind: string; value: string; flags?: string; _re?: RegExp },
    ) => boolean
    const matcher: { kind: string; value: string; flags?: string; _re?: RegExp } = {
      kind: 'regex',
      value: 'ready',
      flags: 'gi',
    }
    expect(match('App is READY', matcher)).toBe(true)
    const cached = matcher._re
    expect(cached).toBeInstanceOf(RegExp)
    // Repeated polls with 'g' flag must not alternate true/false due to stale lastIndex.
    expect(match('App is READY', matcher)).toBe(true)
    expect(matcher._re).toBe(cached)
  })
})
