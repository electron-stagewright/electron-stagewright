import { expect } from 'vite-plus/test'

import { type TransportSession } from '../../src/transports/types.js'

const REF = '[data-sw-ref="901"]'

/** Lists as apps draw them, in a box of their own over the page; `got` logs what each click hit. */
const PAGE = `
  document.querySelector('#scenario')?.remove();
  const box = document.createElement('div');
  box.id = 'scenario';
  box.style.cssText = 'position:fixed;left:0;top:0;width:240px;height:200px;background:#fff;z-index:9';
  document.body.append(box);
  window.got = [];
  const rows = (texts, act) => texts.map((text, i) => {
    const row = document.createElement('div');
    row.dataset.row = i;
    row.style.height = '24px';
    row.textContent = text;
    act(row, i);
    return row;
  });
  const log = (what) => (e) => { got.push(what); e.stopPropagation(); };
  const list = {
    // Each hover shows a button, so the row now reads as the last one did.
    reveal: () => box.append(...rows(Array(4).fill('New chat'), (row, i) => {
      row.onclick = log('row ' + i);
      row.onmouseenter = () => {
        row.insertAdjacentHTML('beforeend', '<button style="float:right">Delete</button>');
        row.lastChild.onclick = log('delete ' + i);
      };
      row.onmouseleave = () => row.querySelector('button').remove();
    })),
    counters: () => box.append(...rows(['0', '1', '2'], (row, i) => {
      row.onclick = () => { got.push('row ' + i); row.textContent = Number(row.textContent) + 1; };
      row.ondblclick = log('double ' + i);
    })),
    // Every click draws all rows again, the chosen one with a mark.
    marks: (chosen) => box.replaceChildren(...rows(['One', 'Two', 'Three'], (row, i) => {
      if (chosen === i) row.insertAdjacentHTML('afterbegin', '<i>v</i> ');
      row.onclick = () => { got.push('row ' + i); list.marks(i); };
      row.ondblclick = log('double ' + i);
    })),
    recycled: (muted) => {
      box.innerHTML = '<div style="height:120px;overflow:auto"><div style="height:9000px;position:relative"></div></div>';
      const scroller = box.firstChild;
      const inner = scroller.firstChild;
      const slots = rows(Array(8).fill(''), (row) => {
        row.style.cssText = 'position:absolute;left:0;right:0;height:24px';
        row.onclick = () => got.push('row ' + row.dataset.row);
      });
      inner.append(...slots);
      const draw = () => slots.forEach((slot, i) => {
        const item = Math.floor(scroller.scrollTop / 24) + i;
        slot.dataset.row = item;
        slot.textContent = 'Item ' + item;
        slot.style.top = item * 24 + 'px';
      });
      let timer;
      scroller.onscroll = () => {
        draw();
        if (!muted) return;
        inner.style.pointerEvents = 'none';
        clearTimeout(timer);
        timer = setTimeout(() => { inner.style.pointerEvents = ''; }, 150);
      };
      draw();
    },
    // Ignores the pointer until it has been still for a while.
    muted: () => list.recycled(true),
    // The row goes away as the pointer reaches it, so the next one is under the pointer.
    removed: () => box.append(...rows(Array(3).fill('Undo'), (row, i) => {
      row.onclick = log('row ' + i);
      row.onmouseenter = () => { if (i === 0) row.remove(); };
    })),
    // Rows that read the same, below a header that shrinks when the list scrolls.
    header: () => {
      box.innerHTML = '<div style="height:60px"></div><div style="height:120px;overflow:auto"></div>';
      const [header, scroller] = box.children;
      scroller.append(...rows(Array(30).fill('Remove'), (row, i) => {
        row.style.height = '40px';
        row.onclick = log('row ' + i);
      }));
      scroller.onscroll = () => { header.style.height = '20px'; };
    },
    // Rows fill in when they come into view, and each one grows as it does.
    loading: () => {
      box.innerHTML = '<div style="height:150px;overflow:auto;overflow-anchor:none"></div>';
      const scroller = box.firstChild;
      const seen = new IntersectionObserver((entries) => entries.forEach(({ target, isIntersecting }) => {
        if (!isIntersecting || target.style.height === '44px') return;
        target.textContent = 'Order ' + target.dataset.row;
        target.style.height = '44px';
      }), { root: scroller });
      scroller.append(...rows(Array(30).fill('Loading'), (row, i) => {
        row.id = 'order-' + i;
        row.onclick = log('row ' + i);
        seen.observe(row);
      }));
    },
    // The app removes the requested row as soon as the action has scrolled to it.
    deleted: () => {
      list.header();
      const scroller = box.lastChild;
      scroller.onscroll = () => scroller.querySelector('[data-row="12"]')?.remove();
    },
  };
  list[arg]();
  return true;`

/** Clicks that must reach the row they name, by selector and by ref, whatever the page does then. */
export async function expectListClicks(session: TransportSession, where: string): Promise<void> {
  const got = () => session.evaluate<readonly string[]>('renderer', 'return got.splice(0);')
  for (const by of ['selector', 'ref']) {
    const named = async (index: number) => {
      const selector = `[data-row="${index}"]`
      if (by === 'selector') return selector
      await session.evaluate(
        'renderer',
        `document.querySelector('${REF}')?.removeAttribute('data-sw-ref');
         document.querySelector(arg).setAttribute('data-sw-ref', '901'); return true;`,
        selector,
      )
      return REF
    }
    const label = (what: string) => `${what} by ${by} in ${where}`

    await session.evaluate('renderer', PAGE, 'reveal')
    for (const row of [0, 1, 3, 2]) {
      await session.click(await named(row))
      expect(await got(), label(`row ${row}`)).toEqual([`row ${row}`])
    }
    for (const list of ['counters', 'marks']) {
      await session.evaluate('renderer', PAGE, list)
      await session.click(await named(0), { clickCount: 2 })
      expect(await got(), label(list)).toEqual(['row 0', 'row 0', 'double 0'])
    }
    for (const [list, row] of [
      ['recycled', 5],
      ['muted', 5],
      ['header', 12],
      ['loading', 14],
    ] as const) {
      await session.evaluate('renderer', PAGE, list)
      await session.click(await named(row))
      expect(await got(), label(list)).toEqual([`row ${row}`])
    }

    for (const [list, row] of [
      ['removed', 0],
      ['deleted', 12],
    ] as const) {
      await session.evaluate('renderer', PAGE, list)
      const click = session.click(await named(row), { timeoutMs: 1_000 })
      await expect(click, label(list)).rejects.toMatchObject({ code: 'SELECTOR_NO_MATCH' })
      expect(await got(), label(list)).toEqual([])
    }
  }
  await session.evaluate('renderer', "document.querySelector('#scenario').remove(); return true;")
}
