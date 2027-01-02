/**
 * Internal MCP SDK v2 isolation seam for `@electron-stagewright/core`.
 *
 * Centralises every `@modelcontextprotocol/server` import so SDK upgrades touch
 * one boundary; intentionally omitted from the public `@electron-stagewright/core`
 * and `plugin-sdk` barrels.
 *
 * @module
 */

export {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  type CallToolResult,
  type Implementation,
  type ListToolsResult,
  type McpServerOptions,
  type ProgressNotification,
  type ProgressToken,
  type ProtocolEra,
  type Transport,
} from '@modelcontextprotocol/server'
export {
  StdioServerTransport,
  serveStdio,
  type StdioServerHandle,
} from '@modelcontextprotocol/server/stdio'
