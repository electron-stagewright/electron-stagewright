import { McpServer, type Transport } from './mcp-sdk.js'

function readProtocolVersion(message: unknown): string | undefined {
  if (
    typeof message !== 'object' ||
    message === null ||
    Array.isArray(message) ||
    !('result' in message)
  ) {
    return undefined
  }
  const result = (message as { readonly result?: unknown }).result
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return undefined
  }
  const version = (result as Record<string, unknown>)['protocolVersion']
  return typeof version === 'string' ? version : undefined
}

/** Observe the SDK's negotiated version without replacing its initialization handler. */
export class EvidenceMcpServer extends McpServer {
  #protocolVersion: string | undefined

  get supportsResourceLinks(): boolean {
    return this.#protocolVersion !== undefined && this.#protocolVersion >= '2025-06-18'
  }

  override connect(transport: Transport): Promise<void> {
    this.#protocolVersion = undefined
    const send: Transport['send'] = (message, options) => {
      const protocolVersion = readProtocolVersion(message)
      if (protocolVersion !== undefined) {
        this.#protocolVersion = protocolVersion
      }
      return transport.send(message, options)
    }
    // Forward callbacks and properties to the original transport. Bind methods to preserve
    // transports with private fields; only outgoing initialize-result observation is added.
    // Intended for stdio and InMemoryTransport; do not proxy v2 HTTP transports that attach
    // per-instance WeakMap metadata to the transport identity.
    const observed = new Proxy(transport, {
      get(target, property) {
        if (property === 'send') return send
        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
      set: (target, property, value: unknown) => Reflect.set(target, property, value, target),
    })
    return super.connect(observed)
  }
}
