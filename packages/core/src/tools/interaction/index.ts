/**
 * Interaction tools — the agent's real-input surface over a renderer: click,
 * type, key, hover, drag, scroll, select, check, set-files. Each resolves a
 * `ref`/`selector` target through the shared `target.ts` machinery and drives
 * the transport's interaction methods.
 *
 * @module
 */

import type { AnyToolDefinition } from '../types.js'
import { clickTool, dragTool, hoverTool } from './pointer.js'
import { dropFileTool } from './dropfile.js'
import { keyTool, keyboardTypeTool, typeIntoEditorTool, typeTool } from './keyboard.js'
import { checkTool, selectOptionTool, setFilesTool } from './form.js'
import { scrollTool } from './scroll.js'

export { clickTool, dragTool, hoverTool } from './pointer.js'
export { dropFileTool } from './dropfile.js'
export { keyTool, keyboardTypeTool, typeIntoEditorTool, typeTool } from './keyboard.js'
export { checkTool, selectOptionTool, setFilesTool } from './form.js'
export { scrollTool } from './scroll.js'

/** The interaction tools registered with the dispatcher by default. */
export const INTERACTION_TOOLS: readonly AnyToolDefinition[] = [
  clickTool,
  hoverTool,
  dragTool,
  dropFileTool,
  typeTool,
  keyboardTypeTool,
  typeIntoEditorTool,
  keyTool,
  selectOptionTool,
  checkTool,
  setFilesTool,
  scrollTool,
]
