/**
 * Form interaction tools: `electron_select_option`, `electron_check`,
 * and `electron_set_files`.
 *
 * `set_files` validates its paths in-process (the MCP server host is where the
 * paths live): each must be absolute and exist, with a sanity cap on count and
 * size so a glob-expanded list or a huge binary fails fast instead of wedging
 * the transport.
 *
 * @module
 */

import { statSync } from 'node:fs'
import path from 'node:path'

import { z } from 'zod'

import { StagewrightError } from '../../errors/registry.js'
import { assertPathsWithinAppRoot } from '../app-root.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { refField, selectorField, sessionIdField, forceField, timeoutField } from './schema.js'
import { runTargetedInteraction } from './target.js'

/** Max files a single `set_files` call accepts. */
const MAX_FILES = 20
/** Max size (bytes) of any single file passed to `set_files`. */
const MAX_FILE_BYTES = 50 * 1024 * 1024

/**
 * Validate file paths for `set_files`: absolute, existing, regular files, within
 * the count and size caps. Throws a registered {@link StagewrightError} the tool
 * layer surfaces as `ABSOLUTE_PATH_REQUIRED` / `FILE_NOT_FOUND` / `BAD_ARGUMENT`.
 */
function validateFilePaths(paths: readonly string[]): void {
  if (paths.length > MAX_FILES) {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      `Too many files: ${paths.length} (max ${MAX_FILES}).`,
      { count: paths.length, max: MAX_FILES },
    )
  }
  for (const filePath of paths) {
    if (!path.isAbsolute(filePath)) {
      throw new StagewrightError(
        'ABSOLUTE_PATH_REQUIRED',
        `File path must be absolute: ${filePath}`,
        { path: filePath },
      )
    }
    let stat
    try {
      stat = statSync(filePath)
    } catch {
      throw new StagewrightError('FILE_NOT_FOUND', `File not found: ${filePath}`, {
        path: filePath,
      })
    }
    if (!stat.isFile()) {
      throw new StagewrightError('FILE_NOT_FOUND', `Not a regular file: ${filePath}`, {
        path: filePath,
      })
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `File too large: ${filePath} (${stat.size} > ${MAX_FILE_BYTES} bytes).`,
        { path: filePath, size: stat.size, max: MAX_FILE_BYTES },
      )
    }
  }
}

/** `electron_select_option` — choose option(s) by value in a <select>. */
export const selectOptionTool: AnyToolDefinition = defineTool({
  name: 'electron_select_option',
  title: 'Select option(s) in a dropdown',
  description: [
    'Select option(s) by value in the <select> identified by ref or selector. Options: force, timeoutMs.',
    'Returns: { ok, session_id, target, selected } (selected = the values actually chosen).',
    'Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), ELEMENT_NOT_VISIBLE (retryable),',
    'ELEMENT_DISABLED, NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    values: z.array(z.string()).min(1).describe('Option values to select.'),
    force: forceField,
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: (args, ctx) =>
    runTargetedInteraction(ctx, args, async (session, selector, opts) => {
      const selected = await session.selectOption(selector, args.values, opts)
      return { target: selector, selected }
    }),
})

function checkFailure(err: unknown, selector: string, checked: boolean): never {
  if (err instanceof StagewrightError) throw err
  const msg = err instanceof Error ? err.message : String(err)
  const firstLine = (msg.split('\n', 1)[0] ?? msg).trim()
  if (!checked && /(?:^|:\s*)(?:Error:\s*)?Cannot uncheck radio button\b/i.test(firstLine)) {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      'Radio buttons cannot be unchecked; use checked: true on another radio in the group.',
    )
  }
  if (/(?:^|:\s*)(?:Error:\s*)?Not a checkbox or radio button$/i.test(firstLine)) {
    throw new StagewrightError('BAD_ARGUMENT', `"${selector}" is not a checkable control.`, {
      selector,
    })
  }
  if (/(?:^|:\s*)(?:Error:\s*)?Clicking the checkbox did not change its state$/i.test(firstLine)) {
    throw new StagewrightError(
      'CHECK_NOT_CONFIRMED',
      `Clicking "${selector}" did not leave it in checked=${String(checked)} state.`,
      { selector, requested: checked },
    )
  }
  throw err
}

/** `electron_check` — check a checkbox/radio/switch or uncheck a checkbox/switch. */
export const checkTool: AnyToolDefinition = defineTool({
  name: 'electron_check',
  title: 'Check or uncheck a checkbox',
  description: [
    'Check or uncheck a checkbox, radio, or ARIA switch/checkbox/radio (checked: true default,',
    'false to uncheck); no-op if already in state (radios cannot be unchecked). Options: force, timeoutMs.',
    'Returns: { ok, session_id, target, checked }.',
    'Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (similar_refs), ELEMENT_NOT_VISIBLE (retryable),',
    'ELEMENT_DISABLED, CHECK_NOT_CONFIRMED, NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    checked: z
      .boolean()
      .optional()
      .describe('Target state: true to check (default), false to uncheck a checkbox.'),
    force: forceField,
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: (args, ctx) => {
    const checked = args.checked ?? true
    return runTargetedInteraction(ctx, args, async (session, selector, opts) => {
      try {
        await session.setChecked(selector, checked, opts)
      } catch (err) {
        checkFailure(err, selector, checked)
      }
      return { target: selector, checked }
    })
  },
})

/** `electron_set_files` — set the files of a file input (absolute paths). */
export const setFilesTool: AnyToolDefinition = defineTool({
  name: 'electron_set_files',
  title: 'Set files on a file input',
  description: [
    'Set the files of the <input type=file> identified by ref or selector. Paths must be ABSOLUTE and',
    `exist on the host running the server (max ${MAX_FILES} files, ${MAX_FILE_BYTES} bytes each).`,
    'Options: timeoutMs. Returns: { ok, session_id, target, files }.',
    'Errors: ABSOLUTE_PATH_REQUIRED (relative path; not retryable), FILE_NOT_FOUND (missing path),',
    'BAD_ARGUMENT (too many/large files, or ref+selector both), SELECTOR_NO_MATCH / REF_NOT_FOUND',
    '(carries similar_refs), NOT_RUNNING.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    paths: z.array(z.string()).min(1).describe('Absolute file paths to attach.'),
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: (args, ctx) =>
    runTargetedInteraction(ctx, args, async (session, selector, opts) => {
      validateFilePaths(args.paths)
      // Same confinement launch enforces: with --app-root set, the host files handed
      // to the file input must live inside the root.
      assertPathsWithinAppRoot(ctx.appRoot, args.paths)
      await session.setInputFiles(selector, args.paths, opts)
      return { target: selector, files: args.paths.length }
    }),
})
