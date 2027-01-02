/**
 * Confinement, symlink, and TOCTOU hardening tests for `@electron-stagewright/plugin-trace`.
 */

import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createServer, defineTool, makeSuccess } from '@electron-stagewright/core'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import tracePlugin, { Recorder, readTrace } from '../src/index.js'
import { verifySafeParentDir, writeFileSafely } from '../src/safe-write.js'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

const echoTool = defineTool({
  name: 'demo_echo',
  description: 'Echo tool for confinement tests.',
  inputSchema: z.object({ value: z.string() }),
  operationType: 'query',
  handler: async (args, ctx) =>
    makeSuccess({ echo: args.value }, { startedAt: ctx.startedAt, now: ctx.now }),
})

const created: string[] = []

afterEach(async () => {
  for (const entry of created.splice(0)) {
    await rm(entry, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function writeValidTrace(filePath: string): Promise<void> {
  const lines = [
    JSON.stringify({
      kind: 'header',
      format: 'stagewright-trace',
      version: 2,
      started_at: 1000,
      core_version: '0.0.0',
    }),
    JSON.stringify({
      kind: 'call',
      seq: 1,
      tool: 'demo_echo',
      ok: true,
      started_at: 1001,
      finished_at: 1002,
      elapsed_ms: 1,
      estimated_tokens: 10,
      args: { value: 'hello' },
      result: { ok: true, echo: 'hello', _meta: { estimated_tokens: 10, elapsed_ms: 1 } },
    }),
    JSON.stringify({
      kind: 'footer',
      complete: true,
      calls: 1,
      overflowed: false,
    }),
  ]
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8')
}

describe('plugin-trace --app-root confinement', () => {
  it('enforces --app-root across trace_start, trace_status, trace_replay, trace_view, and trace_promote', async () => {
    const base = await makeTempDir('sw-trace-confine-')
    const appRoot = path.join(base, 'app')
    const outside = path.join(base, 'outside')
    const outsideSub = path.join(outside, 'nested')
    await mkdir(appRoot)
    await mkdir(outsideSub, { recursive: true })

    const insideTrace = path.join(appRoot, 'inside.jsonl')
    const outsideTrace = path.join(outside, 'outside.jsonl')
    const victimFile = path.join(outside, 'victim.txt')
    await writeValidTrace(insideTrace)
    await writeValidTrace(outsideTrace)
    await writeFile(victimFile, 'UNTOUCHED', 'utf8')

    // Symlink escape fixtures inside appRoot
    const linkDir = path.join(appRoot, 'link-dir')
    const subLink = path.join(appRoot, 'sub-link')
    const danglingLink = path.join(appRoot, 'dangling.jsonl')
    const existingLink = path.join(appRoot, 'existing-link.jsonl')
    await symlink(outside, linkDir, DIR_LINK_TYPE)
    await symlink(outsideSub, subLink, DIR_LINK_TYPE)
    await symlink(path.join(outside, 'never-created.jsonl'), danglingLink, 'file')
    await symlink(outsideTrace, existingLink, 'file')

    const escapeCandidates: string[] = [
      outsideTrace,
      path.join(appRoot, '..', 'outside', 'traversal.jsonl'),
      path.join(linkDir, 'missing-sub', 'trace.jsonl'),
      danglingLink,
      existingLink,
      `${subLink}${path.sep}..${path.sep}outside.jsonl`,
    ]

    if (process.platform !== 'win32') {
      const backslashLink = path.join(appRoot, 'a\\b')
      await symlink(victimFile, backslashLink, 'file')
      escapeCandidates.push(backslashLink)
    }

    const server = await createServer({
      appRoot,
      tools: [echoTool],
      plugins: [tracePlugin],
    })
    try {
      for (const badPath of escapeCandidates) {
        expect(
          await server.dispatcher.dispatch('trace_start', { path: badPath }),
          `trace_start(path=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

        expect(
          await server.dispatcher.dispatch('trace_status', { path: badPath }),
          `trace_status(path=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

        expect(
          await server.dispatcher.dispatch('trace_replay', { path: badPath, dryRun: true }),
          `trace_replay(path=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

        expect(
          await server.dispatcher.dispatch('trace_view', { path: badPath }),
          `trace_view(path=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

        expect(
          await server.dispatcher.dispatch('trace_view', { path: insideTrace, out: badPath }),
          `trace_view(out=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

        expect(
          await server.dispatcher.dispatch('trace_promote', { path: badPath }),
          `trace_promote(path=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

        expect(
          await server.dispatcher.dispatch('trace_promote', { path: insideTrace, out: badPath }),
          `trace_promote(out=${badPath})`,
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      }

      // trace_start with outside dir (both alone and alongside an inside path)
      expect(await server.dispatcher.dispatch('trace_start', { dir: outside })).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
      })
      expect(
        await server.dispatcher.dispatch('trace_start', {
          dir: outside,
          path: path.join(appRoot, 'ok.jsonl'),
        }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

      // Default derived output symlink in trace_view and trace_promote
      const derivedTrace = path.join(appRoot, 'derived.jsonl')
      await writeValidTrace(derivedTrace)
      await symlink(victimFile, path.join(appRoot, 'derived.html'), 'file')
      await symlink(victimFile, path.join(appRoot, 'derived.replay.json'), 'file')

      expect(await server.dispatcher.dispatch('trace_view', { path: derivedTrace })).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
      })
      expect(
        await server.dispatcher.dispatch('trace_promote', { path: derivedTrace }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

      // Verify nothing outside was created or overwritten
      expect(await readFile(victimFile, 'utf8')).toBe('UNTOUCHED')
      expect(await exists(path.join(outside, 'never-created.jsonl'))).toBe(false)
      expect(await exists(path.join(outside, 'missing-sub'))).toBe(false)
      expect(await exists(path.join(outside, 'traversal.jsonl'))).toBe(false)
    } finally {
      await server.close()
    }
  })

  it('rejects out-of-root pluginConfigs.trace.dir on trace_start({}) under --app-root', async () => {
    const base = await makeTempDir('sw-trace-cfgdir-')
    const appRoot = path.join(base, 'app')
    const outside = path.join(base, 'outside')
    await mkdir(appRoot)
    await mkdir(outside)

    const server = await createServer({
      appRoot,
      tools: [echoTool],
      plugins: [tracePlugin],
      pluginConfigs: { trace: { dir: outside } },
    })
    try {
      expect(await server.dispatcher.dispatch('trace_start', {})).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
      })
    } finally {
      await server.close()
    }
  })

  it('defaults trace_start({}) to --app-root and honors in-root config.dir precedence', async () => {
    const base = await makeTempDir('sw-trace-default-')
    const appRoot = path.join(base, 'app')
    const customDir = path.join(appRoot, 'traces')
    await mkdir(customDir, { recursive: true })

    // Without config.dir -> defaults to ctx.appRoot and works end-to-end
    const server1 = await createServer({
      appRoot,
      tools: [echoTool],
      plugins: [tracePlugin],
    })
    try {
      const started = (await server1.dispatcher.dispatch('trace_start', {})) as Record<
        string,
        unknown
      >
      expect(started).toMatchObject({ ok: true, recording: true })
      const tracePath = String(started['path'])
      expect(path.dirname(tracePath)).toBe(path.resolve(appRoot))

      await server1.dispatcher.dispatch('demo_echo', { value: 'e2e' })
      expect(await server1.dispatcher.dispatch('trace_stop', {})).toMatchObject({
        ok: true,
        path: tracePath,
        records: 1,
      })
      expect(await server1.dispatcher.dispatch('trace_status', { path: tracePath })).toMatchObject({
        ok: true,
        records: 1,
      })
      expect(await server1.dispatcher.dispatch('trace_view', { path: tracePath })).toMatchObject({
        ok: true,
      })
      expect(await server1.dispatcher.dispatch('trace_promote', { path: tracePath })).toMatchObject(
        { ok: true },
      )
      expect(
        await server1.dispatcher.dispatch('trace_replay', { path: tracePath, dryRun: true }),
      ).toMatchObject({ ok: true, matched: 1 })
    } finally {
      await server1.close()
    }

    // With in-root config.dir -> config.dir takes precedence over ctx.appRoot
    const server2 = await createServer({
      appRoot,
      tools: [echoTool],
      plugins: [tracePlugin],
      pluginConfigs: { trace: { dir: customDir } },
    })
    try {
      const started = (await server2.dispatcher.dispatch('trace_start', {})) as Record<
        string,
        unknown
      >
      expect(started).toMatchObject({ ok: true, recording: true })
      expect(path.dirname(String(started['path']))).toBe(path.resolve(customDir))
      expect(await server2.dispatcher.dispatch('trace_stop', {})).toMatchObject({ ok: true })
    } finally {
      await server2.close()
    }
  })

  it.skipIf(process.platform !== 'darwin')(
    'permits macOS root-owned /tmp symlink when --app-root is unset',
    async () => {
      const id = randomUUID()
      const tmpDir = `/tmp/stagewright-test-${id}`
      const tmpTrace = `/tmp/stagewright-test-${id}.jsonl`
      const extraPaths: string[] = [tmpDir, tmpTrace, `${tmpTrace}.partial`]
      const prevTmpdir = process.env['TMPDIR']
      const prevTmp = process.env['TMP']
      const prevTemp = process.env['TEMP']
      const server = await createServer({ tools: [echoTool], plugins: [tracePlugin] })

      try {
        // writeFileSafely into /tmp/stagewright-test-<uuid>/a/report.html
        const reportPath = path.join(tmpDir, 'a', 'report.html')
        await writeFileSafely(reportPath, '<html>ok</html>')
        expect(await readFile(reportPath, 'utf8')).toBe('<html>ok</html>')

        // trace_start with explicit /tmp path + trace_view into /tmp nested subdir
        expect(await server.dispatcher.dispatch('trace_start', { path: tmpTrace })).toMatchObject({
          ok: true,
          path: tmpTrace,
        })
        await server.dispatcher.dispatch('demo_echo', { value: 'mac' })
        expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({
          ok: true,
          path: tmpTrace,
        })
        const viewOut = path.join(tmpDir, 'nested', 'view.html')
        expect(
          await server.dispatcher.dispatch('trace_view', { path: tmpTrace, out: viewOut }),
        ).toMatchObject({ ok: true, path: viewOut })

        // trace_start({}) with TMPDIR/TMP/TEMP unset (Node os.tmpdir() falls back to /tmp)
        delete process.env['TMPDIR']
        delete process.env['TMP']
        delete process.env['TEMP']
        const defaultStart = (await server.dispatcher.dispatch('trace_start', {})) as Record<
          string,
          unknown
        >
        expect(defaultStart).toMatchObject({ ok: true, recording: true })
        const defaultPath = String(defaultStart['path'])
        extraPaths.push(defaultPath, `${defaultPath}.partial`)
        expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({ ok: true })
      } finally {
        if (prevTmpdir !== undefined) process.env['TMPDIR'] = prevTmpdir
        else delete process.env['TMPDIR']
        if (prevTmp !== undefined) process.env['TMP'] = prevTmp
        else delete process.env['TMP']
        if (prevTemp !== undefined) process.env['TEMP'] = prevTemp
        else delete process.env['TEMP']
        await server.close()
        for (const p of extraPaths) {
          await rm(p, { recursive: true, force: true })
        }
      }
    },
  )
})

describe('trace_view and writeFileSafely symlink hardening', () => {
  it('trace_view refuses symlink targets and symlinked parent ancestors without --app-root', async () => {
    const base = await makeTempDir('sw-view-sym-')
    const victim = path.join(base, 'victim.txt')
    const outsideDir = path.join(base, 'outside-dir')
    await mkdir(outsideDir)
    await writeFile(victim, 'KEEP_ME', 'utf8')

    const traceFile = path.join(base, 'trace.jsonl')
    await writeValidTrace(traceFile)

    const existingSymlink = path.join(base, 'existing.html')
    const danglingSymlink = path.join(base, 'dangling.html')
    const symlinkDir = path.join(base, 'sym-dir')
    await symlink(victim, existingSymlink, 'file')
    await symlink(path.join(outsideDir, 'dangling-target.html'), danglingSymlink, 'file')
    await symlink(outsideDir, symlinkDir, DIR_LINK_TYPE)

    const server = await createServer({ tools: [echoTool], plugins: [tracePlugin] })
    try {
      for (const badOut of [
        existingSymlink,
        danglingSymlink,
        path.join(symlinkDir, 'missing-sub', 'report.html'),
      ]) {
        expect(
          await server.dispatcher.dispatch('trace_view', { path: traceFile, out: badOut }),
          `trace_view(out=${badOut})`,
        ).toMatchObject({ ok: false, code: 'trace.ARTIFACT_WRITE_FAILED' })
      }
      expect(await readFile(victim, 'utf8')).toBe('KEEP_ME')
      expect(await exists(path.join(outsideDir, 'dangling-target.html'))).toBe(false)
      expect(await exists(path.join(outsideDir, 'missing-sub'))).toBe(false)
    } finally {
      await server.close()
    }
  })

  it('writeFileSafely rejects symlink ancestors, dangling symlinks, and external links to confinedRoot', async () => {
    const base = await makeTempDir('sw-safewrite-')
    const outside = path.join(base, 'outside')
    const realRoot = path.join(base, 'real-root')
    const linkRoot = path.join(base, 'link-root')
    const externalLinkToRoot = path.join(base, 'evil-link-to-root')
    await mkdir(outside)
    await mkdir(realRoot)
    await symlink(realRoot, linkRoot, DIR_LINK_TYPE)
    await symlink(realRoot, externalLinkToRoot, DIR_LINK_TYPE)

    const symDir = path.join(base, 'sym-dir')
    const danglingDir = path.join(base, 'dangling-dir')
    const victim = path.join(outside, 'victim.ts')
    const symTarget = path.join(base, 'sym-target.ts')
    await writeFile(victim, 'ORIGINAL', 'utf8')
    await symlink(outside, symDir, DIR_LINK_TYPE)
    await symlink(path.join(outside, 'does-not-exist'), danglingDir, DIR_LINK_TYPE)
    await symlink(victim, symTarget, 'file')

    // Without confinedRoot
    await expect(writeFileSafely(path.join(symDir, 'missing-sub', 'spec.ts'), 'x')).rejects.toThrow(
      /symlink/i,
    )
    await expect(writeFileSafely(path.join(symDir, 'a', 'b', 'spec.ts'), 'x')).rejects.toThrow(
      /symlink/i,
    )
    await expect(
      writeFileSafely(path.join(danglingDir, 'missing-sub', 'spec.ts'), 'x'),
    ).rejects.toThrow(/symlink/i)
    await expect(writeFileSafely(path.join(symDir, 'direct.ts'), 'x')).rejects.toThrow(/symlink/i)
    await expect(writeFileSafely(symTarget, 'x')).rejects.toThrow(/symlink/i)

    // Normal missing nested subdirs under tmpdir work
    const okFile = path.join(base, 'fresh', 'nested', 'spec.ts')
    await writeFileSafely(okFile, 'ok')
    expect(await readFile(okFile, 'utf8')).toBe('ok')

    // With confinedRoot: refuse internal symlink ancestor above an existing subdir
    const internalTarget = path.join(realRoot, 'target-dir')
    const existingSub = path.join(internalTarget, 'existing-sub')
    await mkdir(existingSub, { recursive: true })
    const internalLink = path.join(realRoot, 'symlink-to-inside')
    await symlink(internalTarget, internalLink, DIR_LINK_TYPE)

    await expect(
      writeFileSafely(path.join(internalLink, 'existing-sub', 'spec.ts'), 'x', {
        confinedRoot: realRoot,
      }),
    ).rejects.toThrow(/symlink/i)

    // Refuse external user symlink pointing to confinedRoot (both direct and through existing subdir)
    await expect(
      writeFileSafely(path.join(externalLinkToRoot, 'spec.ts'), 'x', { confinedRoot: realRoot }),
    ).rejects.toThrow(/symlink/i)
    await expect(
      writeFileSafely(path.join(externalLinkToRoot, 'target-dir', 'existing-sub', 'spec.ts'), 'x', {
        confinedRoot: realRoot,
      }),
    ).rejects.toThrow(/symlink/i)

    // Allow symlinked confinedRoot accessed via its symlink path or its canonical path
    const viaLink = path.join(linkRoot, 'new-a', 'ok1.ts')
    const viaCanonical = path.join(realRoot, 'new-b', 'ok2.ts')
    await writeFileSafely(viaLink, 'via-link', { confinedRoot: linkRoot })
    await writeFileSafely(viaCanonical, 'via-canonical', { confinedRoot: linkRoot })
    expect(await readFile(viaLink, 'utf8')).toBe('via-link')
    expect(await readFile(viaCanonical, 'utf8')).toBe('via-canonical')

    // On case-insensitive FS (macOS/Windows), case-varied symlinked confinedRoot is allowed
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperLink = path.join(base, 'LINK-ROOT', 'new-c', 'ok3.ts')
      await writeFileSafely(upperLink, 'via-case', { confinedRoot: linkRoot })
      expect(await readFile(upperLink, 'utf8')).toBe('via-case')
    }

    expect(await readFile(victim, 'utf8')).toBe('ORIGINAL')
  })

  it('rejects unconfined writes and verification through a symlink ancestor above an existing subdir', async () => {
    const base = await makeTempDir('sw-unconfined-anc-')
    const outside = path.join(base, 'outside')
    const existingSub = path.join(outside, 'existing-sub')
    await mkdir(existingSub, { recursive: true })
    const symDir = path.join(base, 'sym-dir')
    await symlink(outside, symDir, DIR_LINK_TYPE)

    await expect(
      writeFileSafely(path.join(symDir, 'existing-sub', 'new-child', 'pwned.html'), 'x'),
    ).rejects.toThrow(/symlink/i)
    expect(await exists(path.join(existingSub, 'new-child'))).toBe(false)
    await expect(
      verifySafeParentDir(path.join(symDir, 'existing-sub', 'pwned.html')),
    ).rejects.toThrow(/symlink/i)
  })

  it('rejects symlink detours resolving back to confinedRoot (internal up-link and external evil-parent)', async () => {
    const base = await makeTempDir('sw-detour-root-')
    const realRoot = path.join(base, 'real-root')
    const linkRoot = path.join(base, 'link-root')
    await mkdir(realRoot)
    await symlink(realRoot, linkRoot, DIR_LINK_TYPE)

    const upLink = path.join(realRoot, 'up')
    await symlink(base, upLink, DIR_LINK_TYPE)
    await expect(
      writeFileSafely(path.join(upLink, 'real-root', 'via-up.ts'), 'x', {
        confinedRoot: realRoot,
      }),
    ).rejects.toThrow(/symlink/i)

    const evilParent = path.join(base, 'evil-parent')
    await symlink(base, evilParent, DIR_LINK_TYPE)
    await expect(
      writeFileSafely(path.join(evilParent, 'real-root', 'via-evil-parent.ts'), 'x', {
        confinedRoot: realRoot,
      }),
    ).rejects.toThrow(/symlink/i)
    await expect(
      writeFileSafely(path.join(evilParent, 'link-root', 'via-evil-parent.ts'), 'x', {
        confinedRoot: linkRoot,
      }),
    ).rejects.toThrow(/symlink/i)
  })

  it('rejects targetPath equal to confinedRoot without creating its parent directory', async () => {
    const base = await makeTempDir('sw-target-eq-root-')
    const realRoot = path.join(base, 'real-root')
    await mkdir(realRoot)

    await expect(writeFileSafely(realRoot, 'x', { confinedRoot: realRoot })).rejects.toThrow(
      /confined root/i,
    )
    const missingParent = path.join(base, 'missing-parent')
    const missingRoot = path.join(missingParent, 'missing-root')
    await expect(writeFileSafely(missingRoot, 'x', { confinedRoot: missingRoot })).rejects.toThrow(
      /confined root/i,
    )
    expect(await exists(missingParent)).toBe(false)
  })
})

describe('Recorder symlink, TOCTOU, and unrecoverable partial hardening', () => {
  it('Recorder.start rejects symlink targets, symlinked ancestors, and raw traversal outside confinedRoot', async () => {
    const base = await makeTempDir('sw-rec-start-')
    const appRoot = path.join(base, 'app')
    const outside = path.join(base, 'outside')
    const outsideSub = path.join(outside, 'nested')
    await mkdir(appRoot)
    await mkdir(outsideSub, { recursive: true })

    const victim = path.join(outside, 'victim.jsonl')
    await writeFile(victim, 'KEEP', 'utf8')

    const existingTargetLink = path.join(base, 'existing-target.jsonl')
    const danglingTargetLink = path.join(base, 'dangling-target.jsonl')
    const symDir = path.join(base, 'sym-dir')
    const subLink = path.join(appRoot, 'sub-link')
    await symlink(victim, existingTargetLink, 'file')
    await symlink(path.join(outside, 'dangling.jsonl'), danglingTargetLink, 'file')
    await symlink(outside, symDir, DIR_LINK_TYPE)
    await symlink(outsideSub, subLink, DIR_LINK_TYPE)

    const makeRec = (target: string, confinedRoot?: string) =>
      new Recorder({
        path: target,
        maxRecords: 10,
        redact: [],
        coreVersion: '0.0.0',
        startedAt: 1,
        ...(confinedRoot !== undefined ? { confinedRoot } : {}),
      })

    await expect(makeRec(existingTargetLink).start()).rejects.toThrow(/symlink/i)
    await expect(makeRec(danglingTargetLink).start()).rejects.toThrow(/symlink/i)
    await expect(makeRec(path.join(symDir, 'missing-sub', 'trace.jsonl')).start()).rejects.toThrow(
      /symlink/i,
    )
    await expect(
      makeRec(`${subLink}${path.sep}..${path.sep}outside.jsonl`, appRoot).start(),
    ).rejects.toThrow(/confined root/i)

    expect(await readFile(victim, 'utf8')).toBe('KEEP')
    expect(await exists(path.join(outside, 'missing-sub'))).toBe(false)
  })

  it('Recorder.stop refuses final target or parent directory swapped to a symlink after start', async () => {
    const base = await makeTempDir('sw-rec-toctou-')
    const outside = path.join(base, 'outside')
    await mkdir(outside)
    const victim = path.join(outside, 'victim.jsonl')
    await writeFile(victim, 'UNTOUCHED', 'utf8')

    // Case 1: final target swapped to a symlink after start()
    const target1 = path.join(base, 'swap-target.jsonl')
    const rec1 = new Recorder({
      path: target1,
      maxRecords: 10,
      redact: [],
      coreVersion: '0.0.0',
      startedAt: 1,
    })
    await rec1.start()
    await symlink(victim, target1, 'file')
    await expect(rec1.stop()).rejects.toThrow(/symlink/i)
    expect(await readFile(victim, 'utf8')).toBe('UNTOUCHED')
    // Cleanup target symlink and confirm retry still succeeds because partial is intact
    await rm(target1)
    await expect(rec1.stop()).resolves.toMatchObject({ path: target1 })
    expect((await readTrace(target1)).complete).toBe(true)

    // Case 2: parent directory swapped to a symlink between start() and stop()
    const subDir = path.join(base, 'swap-dir')
    await mkdir(subDir)
    const target2 = path.join(subDir, 'trace.jsonl')
    const rec2 = new Recorder({
      path: target2,
      maxRecords: 10,
      redact: [],
      coreVersion: '0.0.0',
      startedAt: 1,
    })
    await rec2.start()
    // Replace subDir with a symlink to outside (even containing a dummy partial file)
    const decoyPartial = path.join(outside, 'trace.jsonl.partial')
    await rm(subDir, { recursive: true, force: true })
    await symlink(outside, subDir, DIR_LINK_TYPE)
    await writeFile(decoyPartial, '{"kind":"header"}\n', 'utf8')
    await expect(rec2.stop()).rejects.toThrow(/symlink/i)
    expect(rec2.unrecoverable).toBe(true)
    expect(await readFile(decoyPartial, 'utf8')).toBe('{"kind":"header"}\n')
    expect(await exists(path.join(outside, 'trace.jsonl'))).toBe(false)

    // Case 3: parent dir swapped mid-recording before a buffered record() drain and trace_stop
    const subDir3 = path.join(base, 'swap-dir-live')
    await mkdir(subDir3)
    const target3 = path.join(subDir3, 'live.jsonl')
    const decoyLivePartial = path.join(outside, 'live.jsonl.partial')
    const server = await createServer({ tools: [echoTool], plugins: [tracePlugin] })
    try {
      expect(await server.dispatcher.dispatch('trace_start', { path: target3 })).toMatchObject({
        ok: true,
        path: target3,
      })
      await rm(subDir3, { recursive: true, force: true })
      await symlink(outside, subDir3, DIR_LINK_TYPE)
      await writeFile(decoyLivePartial, '{"kind":"header"}\n', 'utf8')

      // Buffered dispatch must NOT append into decoy partial across the swapped symlink
      await server.dispatcher.dispatch('demo_echo', { value: 'must-not-leak' })
      const stopRes = (await server.dispatcher.dispatch('trace_stop', {})) as Record<
        string,
        unknown
      >
      expect(stopRes).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_WRITE_FAILED',
        details: {
          path: target3,
          partial_path: `${target3}.partial`,
          recording_ended: true,
        },
      })
      expect(await readFile(decoyLivePartial, 'utf8')).toBe('{"kind":"header"}\n')
      expect(await exists(path.join(outside, 'live.jsonl'))).toBe(false)

      // Active recording was released so a fresh trace_start succeeds immediately
      const freshTrace = path.join(base, 'after-swap.jsonl')
      expect(await server.dispatcher.dispatch('trace_start', { path: freshTrace })).toMatchObject({
        ok: true,
        path: freshTrace,
      })
      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({ ok: true })
    } finally {
      await server.close()
    }
  })

  it('releases active state and budget guard when .partial is deleted mid-recording or before retry', async () => {
    const base = await makeTempDir('sw-rec-partial-del-')

    // Case 1: .partial deleted mid-recording with enforced budget guard
    const trace1 = path.join(base, 'mid-delete.jsonl')
    const server = await createServer({ tools: [echoTool], plugins: [tracePlugin] })
    try {
      expect(
        await server.dispatcher.dispatch('trace_start', {
          path: trace1,
          budgetTokens: 1,
          enforce: true,
        }),
      ).toMatchObject({ ok: true })
      // Trigger one call to exceed the 1-token budget so the guard is actively blocking calls
      await server.dispatcher.dispatch('demo_echo', { value: 'over-budget' })
      expect(await server.dispatcher.dispatch('demo_echo', { value: 'blocked' })).toMatchObject({
        ok: false,
        code: 'trace.BUDGET_EXCEEDED',
      })

      // Delete .partial out from under the active recording
      await rm(`${trace1}.partial`)
      const stopRes = (await server.dispatcher.dispatch('trace_stop', {})) as Record<
        string,
        unknown
      >
      expect(stopRes).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_WRITE_FAILED',
        details: {
          path: trace1,
          partial_path: `${trace1}.partial`,
          recording_ended: true,
        },
      })
      expect(
        (stopRes['next_actions'] as string[] | undefined)?.some((a) => a.includes('trace_start')),
      ).toBe(true)

      // Guard and active recording must both be released
      expect(await server.dispatcher.dispatch('demo_echo', { value: 'unblocked' })).toMatchObject({
        ok: true,
        echo: 'unblocked',
      })
      const trace2 = path.join(base, 'after-mid-delete.jsonl')
      expect(await server.dispatcher.dispatch('trace_start', { path: trace2 })).toMatchObject({
        ok: true,
        path: trace2,
      })
      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({ ok: true })

      // Case 2: final-path collision -> failed trace_stop -> delete .partial -> second trace_stop ends cleanly -> new trace_start works
      const trace3 = path.join(base, 'retry-delete.jsonl')
      expect(await server.dispatcher.dispatch('trace_start', { path: trace3 })).toMatchObject({
        ok: true,
      })
      await server.dispatcher.dispatch('demo_echo', { value: 'before-collision' })
      await mkdir(trace3)
      const firstStop = (await server.dispatcher.dispatch('trace_stop', {})) as Record<
        string,
        unknown
      >
      expect(firstStop).toMatchObject({ ok: false, code: 'trace.ARTIFACT_WRITE_FAILED' })
      expect((firstStop['details'] as Record<string, unknown>)['recording_ended']).toBeUndefined()

      await rm(`${trace3}.partial`)
      const secondStop = (await server.dispatcher.dispatch('trace_stop', {})) as Record<
        string,
        unknown
      >
      expect(secondStop).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_WRITE_FAILED',
        details: {
          path: trace3,
          partial_path: `${trace3}.partial`,
          recording_ended: true,
        },
      })

      const trace4 = path.join(base, 'after-retry-delete.jsonl')
      expect(await server.dispatcher.dispatch('trace_start', { path: trace4 })).toMatchObject({
        ok: true,
        path: trace4,
      })
      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({ ok: true })
    } finally {
      await server.close()
    }

    // Case 3: failed background drain before stop() must reject immediately instead of spinning in #flush()
    const trace5 = path.join(base, 'drain-fail-before-stop.jsonl')
    const rec5 = new Recorder({
      path: trace5,
      maxRecords: 10,
      redact: [],
      coreVersion: '0.0.0',
      startedAt: 1,
    })
    await rec5.start()
    await rm(`${trace5}.partial`)
    rec5.record({
      tool: 'demo_echo',
      args: { value: 'after-delete' },
      result: { ok: true, echo: 'after-delete', _meta: { estimated_tokens: 5, elapsed_ms: 1 } },
      startedAt: 2,
      finishedAt: 3,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await expect(rec5.stop()).rejects.toThrow(/ENOENT/i)
    expect(rec5.unrecoverable).toBe(true)
  })
})
