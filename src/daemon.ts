/**
 * The resident process: it owns the store, follows Slack on the session imported from a browser profile, and serves
 * JSON-RPC on a Unix socket (0600 inside a 0700 directory, so only this OS user connects). Clients call methods and,
 * after `subscribe`, receive every event as an `event` notification.
 *
 * The Slack cookie lives in this process's memory only. What is kept on disk is the browser profile it came from,
 * so the next start reads it from that profile again.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { encode, RpcError, serveRpc } from './rpc.ts'
import { openStore } from './store.ts'
import { inbox, markDone, type Thread, type Trigger } from './intake.ts'
import { CHANNEL_ID, createSlackClient, EMOJI_NAME, linkMentions, MESSAGE_TS, type SlackClient } from './slack.ts'
import { startSlackSync, type SlackStatus } from './slack-sync.ts'
import { BROWSERS, readSlackCookie, safeStoragePassword, scanBrowsers, type BrowserProfile } from './chrome-cookies.ts'
import type { Paths } from './paths.ts'

export const VERSION = '0.1.0'
const MAX_TEXT = 40_000

export type CoreEvent =
  | { type: 'trigger.received'; at: number; trigger: Trigger; thread: Thread }
  | { type: 'thread.updated'; at: number; thread: Thread }
  | { type: 'message.sent'; at: number; channel: string; ts: string; threadKey: string }
  | { type: 'slack.status'; at: number; status: SlackStatus }

export type DaemonDeps = {
  p: Paths
  /** Where browsers keep their profiles: the user's home. */
  browserHome?: string
  /** The Slack `d` cookie of one browser profile. */
  readCookie?: (profile: BrowserProfile) => Promise<string>
  slackClient?: (cookie: string) => SlackClient
  log?: (msg: string) => void
  now?: () => number
}

type CoreState = { slackProfile?: string; slackCursor?: number }

const str = (v: unknown, what: string, re?: RegExp): string => {
  if (typeof v !== 'string' || !v || (re && !re.test(v))) throw new RpcError(400, `${what} is missing or malformed`)
  return v
}

const alive = (sock: string) => new Promise<boolean>(res => {
  const s = connect(sock)
  s.once('connect', () => { s.destroy(); res(true) })
  s.once('error', () => res(false))
})

export async function startDaemon(d: DaemonDeps) {
  const { p } = d
  const now = d.now ?? Date.now
  const log = d.log ?? (() => {})
  const browserHome = d.browserHome ?? homedir()
  const readCookie = d.readCookie ?? ((pr: BrowserProfile) => readSlackCookie(pr.path, () => safeStoragePassword(BROWSERS.find(b => b.id === pr.browser)!.keychain)))
  const slackClient = d.slackClient ?? ((cookie: string) => createSlackClient({ cookie }))

  // macOS caps a Unix socket path at 104 bytes, Linux at 108.
  if (Buffer.byteLength(p.sock) > 103) throw new Error(`socket path is longer than 103 bytes, set a shorter SERVANT_HOME: ${p.sock}`)
  if (await alive(p.sock)) throw new Error(`servant-core is already running on ${p.sock}`)
  mkdirSync(p.home, { recursive: true, mode: 0o700 })
  chmodSync(p.home, 0o700)

  const readState = (): CoreState => { try { return JSON.parse(readFileSync(p.state, 'utf8')) } catch { return {} } }
  const setState = (patch: Partial<CoreState>) => writeFileSync(p.state, JSON.stringify({ ...readState(), ...patch }, null, 2), { mode: 0o600 })

  const store = openStore(p.db, now)
  const subscribers = new Set<Socket>()
  const sockets = new Set<Socket>()
  const emit = (e: CoreEvent) => { const line = encode({ jsonrpc: '2.0', method: 'event', params: e as unknown as Record<string, unknown> }); for (const s of subscribers) if (!s.destroyed) s.write(line) }

  let client: SlackClient | null = null
  let sync: ReturnType<typeof startSlackSync> | null = null
  let offStatus: SlackStatus = { state: 'off', team: null, backfill: null, error: null }
  const status = (): SlackStatus & { profile: string | null } => ({ ...(sync?.status() ?? offStatus), profile: readState().slackProfile ?? null })
  const onStatus = (s: SlackStatus) => {
    emit({ type: 'slack.status', at: now(), status: s })
    if (!s.backfill) log(`slack ${s.state}${s.error ? ` ${s.error}` : ''}`)
  }

  const stopSlack = () => { sync?.stop(); sync = null; client = null }
  const startSlack = (cookie: string) => {
    stopSlack()
    client = slackClient(cookie)
    sync = startSlackSync({
      client, store, now, onStatus,
      onTrigger: (trigger, thread) => emit({ type: 'trigger.received', at: now(), trigger, thread }),
      cursor: { get: () => readState().slackCursor, set: at => setState({ slackCursor: at }) },
    })
    return sync.ready
  }

  const profiles = () => scanBrowsers(browserHome)
  /** Reads the session of a profile (the only one signed in to Slack when none is named) and starts syncing on it. */
  const importFrom = async (id?: string) => {
    const listing = profiles()
    const signedIn = listing.profiles.filter(x => x.hasSlack)
    const pick = id ? listing.profiles.find(x => x.id === id) : signedIn.length === 1 ? signedIn[0] : undefined
    if (!pick) {
      throw new RpcError(400, id ? `no browser profile ${id}`
        : signedIn.length ? `several profiles are signed in to Slack, name one: ${signedIn.map(x => x.id).join(', ')}`
        : listing.problem === 'denied' ? 'macOS refused to let this process read the browser profiles; give it Full Disk Access'
        : 'no browser profile is signed in to Slack')
    }
    if (!pick.hasSlack) throw new RpcError(400, `${pick.id} is not signed in to Slack`)
    const cookie = await readCookie(pick)
    setState({ slackProfile: pick.id })
    await startSlack(cookie)
    return status()
  }

  const ready = (async () => {
    const saved = readState().slackProfile
    if (!saved) return
    try { await importFrom(saved) } catch (e) {
      offStatus = { ...offStatus, state: 'offline', error: e instanceof Error ? e.message : String(e) }
      onStatus(offStatus)
    }
  })()

  const connected = () => {
    if (!client?.me() || sync?.status().state === 'dead') throw new RpcError(503, 'Slack is not connected')
    return client
  }

  /** Where a post goes: a stored Thread's channel and root, or an explicit channel (and thread). */
  const target = (q: Record<string, unknown>): { channel: string; threadTs?: string } => {
    if (q.threadKey !== undefined) {
      const th = store.get<Thread>('threads', str(q.threadKey, 'threadKey'))
      if (!th) throw new RpcError(404, `no thread ${q.threadKey}`)
      return th.channelId.startsWith('D') ? { channel: th.channelId } : { channel: th.channelId, threadTs: th.rootTs }
    }
    return { channel: str(q.channel, 'channel', CHANNEL_ID), ...(q.threadTs !== undefined ? { threadTs: str(q.threadTs, 'threadTs', MESSAGE_TS) } : {}) }
  }

  let stopping: (() => void) | null = null
  const server: Server = createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => { subscribers.delete(socket); sockets.delete(socket) })
    serveRpc(socket, {
      ping: () => ({ pid: process.pid, version: VERSION }),
      subscribe: (_q, s) => { subscribers.add(s as Socket); return { status: status() } },
      status: () => status(),
      'slack.profiles': () => {
        const l = profiles()
        return { problem: l.problem, profiles: l.profiles.map(({ id, label, name, hasSlack }) => ({ id, browser: label, name, hasSlack })) }
      },
      'slack.import': q => importFrom(q.profile === undefined ? undefined : str(q.profile, 'profile')),
      'slack.reconnect': () => {
        const saved = readState().slackProfile
        if (!saved) throw new RpcError(409, 'no Slack session imported yet')
        return importFrom(saved)
      },
      'slack.forget': () => {
        stopSlack()
        setState({ slackProfile: undefined })
        offStatus = { state: 'off', team: null, backfill: null, error: null }
        return status()
      },
      'inbox.list': q => inbox(store, { limit: Math.max(1, Math.min(200, Number(q.limit) || 20)), before: typeof q.before === 'number' ? q.before : undefined, mentionsMe: q.mentionsMe === true }),
      'thread.get': q => {
        const key = str(q.threadKey, 'threadKey')
        const thread = store.get<Thread>('threads', key)
        if (!thread) throw new RpcError(404, `no thread ${key}`)
        const limit = Math.max(1, Math.min(200, Number(q.limit) || 50))
        const name = (table: 'users' | 'channels', id: string) => store.get<{ id: string; name: string }>(table, id)?.name ?? null
        const messages = store.page<Trigger>('triggers', { where: { field: 'threadKey', value: key }, order: 'at', limit }).reverse()
          .map(({ blocks: _b, ...t }) => ({ ...t, actorName: name('users', t.actorId) }))
        return { thread, channelName: name('channels', thread.channelId), messages }
      },
      'thread.done': q => {
        const thread = markDone(store, str(q.threadKey, 'threadKey'))
        emit({ type: 'thread.updated', at: now(), thread })
        return thread
      },
      'slack.post': async q => {
        const text = str(q.text, 'text')
        if (text.length > MAX_TEXT) throw new RpcError(400, `text is longer than ${MAX_TEXT} characters`)
        const to = target(q)
        const sent = await connected().post(to.channel, to.threadTs, linkMentions(text, store.list<{ id: string; name: string }>('users')), q.mark !== false)
        const threadKey = sent.channel.startsWith('D') ? `slack:${sent.channel}` : `slack:${sent.channel}:${to.threadTs ?? sent.ts}`
        emit({ type: 'message.sent', at: now(), channel: sent.channel, ts: sent.ts, threadKey })
        return { ...sent, threadKey }
      },
      'slack.react': async q => {
        const name = str(q.name, 'name', EMOJI_NAME)
        let channel: string, ts: string
        if (q.triggerId !== undefined) {
          const t = store.get<Trigger>('triggers', str(q.triggerId, 'triggerId'))
          if (!t) throw new RpcError(404, `no message ${q.triggerId}`)
          channel = t.channelId
          ts = t.externalId.slice(t.channelId.length + 1)
        } else {
          channel = str(q.channel, 'channel', CHANNEL_ID)
          ts = str(q.ts, 'ts', MESSAGE_TS)
        }
        await connected().react(channel, ts, name)
        return { channel, ts, name }
      },
      shutdown: () => { setTimeout(() => stopping?.(), 10); return true },
    })
  })
  rmSync(p.sock, { force: true })
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(p.sock, () => res()) })
  chmodSync(p.sock, 0o600)

  const close = async () => {
    stopSlack()
    for (const s of sockets) s.destroy()
    await new Promise(r => server.close(r))
    rmSync(p.sock, { force: true })
    store.close()
  }
  return { close, ready, store, status, onShutdown(f: () => void) { stopping = f } }
}
