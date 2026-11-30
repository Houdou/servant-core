import { connect } from 'node:net'
import { rpcClient, type RpcClient } from './rpc.ts'
import type { Paths } from './paths.ts'

/** A JSON-RPC client on the daemon's socket. `onEvent` receives notifications once `subscribe` is called. */
export async function connectCore(p: Paths, onEvent?: (method: string, params: Record<string, unknown>) => void): Promise<RpcClient> {
  const sock = connect(p.sock)
  await new Promise<void>((res, rej) => {
    sock.once('connect', res)
    sock.once('error', () => rej(new Error(`servant-core is not running (no socket at ${p.sock})`)))
  })
  return rpcClient(sock, onEvent)
}
