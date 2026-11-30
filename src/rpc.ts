import type { Socket } from 'node:net'

/** JSON-RPC 2.0 over newline-delimited JSON, spoken on the servant-core socket. */
export type RpcRequest = { jsonrpc: '2.0'; id: number; method: string; params?: Record<string, unknown> }
export type RpcResponse = { jsonrpc: '2.0'; id: number; result?: unknown; error?: { code: number; message: string } }
export type RpcNotification = { jsonrpc: '2.0'; method: string; params?: Record<string, unknown> }
export type RpcMessage = RpcRequest | RpcResponse | RpcNotification

export const encode = (m: RpcMessage): string => JSON.stringify(m) + '\n'

/** Splits a byte stream into JSON lines. A line that does not parse is dropped. */
export function lineReader(onMessage: (m: RpcMessage) => void) {
  let buf = ''
  return (chunk: Buffer | string) => {
    buf += chunk.toString()
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try { onMessage(JSON.parse(line)) } catch { /* not a message */ }
    }
  }
}

export class RpcError extends Error {
  code: number
  constructor(code: number, message: string) { super(message); this.code = code }
}

export type Handler = (params: Record<string, unknown>, socket: Socket) => unknown | Promise<unknown>

/** Serves requests on one connected socket. */
export function serveRpc(socket: Socket, handlers: Record<string, Handler>) {
  socket.on('data', lineReader(async m => {
    if (!('method' in m) || !('id' in m)) return
    const req = m as RpcRequest
    const h = handlers[req.method]
    if (!h) { socket.write(encode({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `unknown method ${req.method}` } })); return }
    try {
      const result = await h(req.params ?? {}, socket)
      if (!socket.destroyed) socket.write(encode({ jsonrpc: '2.0', id: req.id, result: result ?? null }))
    } catch (e) {
      const code = e instanceof RpcError ? e.code : -32000
      if (!socket.destroyed) socket.write(encode({ jsonrpc: '2.0', id: req.id, error: { code, message: e instanceof Error ? e.message : String(e) } }))
    }
  }))
}

/** A client over one socket. Pending calls fail when the socket closes. */
export function rpcClient(socket: Socket, onNotification?: (method: string, params: Record<string, unknown>) => void) {
  let next = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  socket.on('data', lineReader(m => {
    if ('id' in m && !('method' in m)) {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      if (m.error) p.reject(new RpcError(m.error.code, m.error.message)); else p.resolve(m.result)
    } else if ('method' in m && !('id' in m)) onNotification?.(m.method, m.params ?? {})
  }))
  const fail = () => { for (const p of pending.values()) p.reject(new Error('connection closed')); pending.clear() }
  socket.on('close', fail)
  socket.on('error', fail)
  return {
    call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
      const id = next++
      return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, timeoutMs)
        pending.set(id, { resolve: v => { clearTimeout(t); resolve(v as T) }, reject: e => { clearTimeout(t); reject(e) } })
        socket.write(encode({ jsonrpc: '2.0', id, method, params }))
      })
    },
    close() { socket.end() },
  }
}
export type RpcClient = ReturnType<typeof rpcClient>
