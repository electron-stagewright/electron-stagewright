import {
  McpServer,
  type Implementation,
  type McpServerOptions,
  type ProtocolEra,
  type Transport,
} from './mcp-sdk.js'

/** Observe the SDK's negotiated version without replacing its initialization handler. */
export class EvidenceMcpServer extends McpServer {
  readonly #era: ProtocolEra
  #protocolVersion: string | undefined

  constructor(serverInfo: Implementation, options?: McpServerOptions, era: ProtocolEra = 'legacy') {
    super(serverInfo, options)
    this.#era = era
  }

  get supportsResourceLinks(): boolean {
    if (this.#era === 'modern') return true
    return this.#protocolVersion !== undefined && this.#protocolVersion >= '2025-06-18'
  }

  override connect(transport: Transport): Promise<void> {
    if (this.#era === 'modern') return super.connect(transport)
    this.#protocolVersion = undefined
    const send: Transport['send'] = (message, options) => {
      if (
        'result' in message &&
        message.result !== null &&
        typeof message.result === 'object' &&
        typeof message.result['protocolVersion'] === 'string'
      ) {
        this.#protocolVersion = message.result['protocolVersion']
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
