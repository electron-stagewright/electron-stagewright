# Support

If you need help connecting Electron Stagewright to an MCP host or driving your Electron app:

1. Run `electron-stagewright doctor --json --app-root "$PWD"` from your app directory, prefixed with `pnpm exec` or your [`npx` package list](../docs/guides/connect-your-mcp-client.md#agent-quick-reference-environment-doctor) unless it is installed globally — it checks Node.js, Playwright, Electron binary alignment, display environment, and configured paths.
2. Check the [Troubleshooting guide](../docs/guides/connect-your-mcp-client.md#troubleshooting) and the [documentation site](https://electron-stagewright.github.io/electron-stagewright/).
3. Search [existing issues](https://github.com/electron-stagewright/electron-stagewright/issues) before opening a new one.
4. For bugs, include the redacted output of that command in the Bug Report form.
5. For security vulnerabilities, follow [SECURITY.md](./SECURITY.md) privately rather than opening a public issue.
