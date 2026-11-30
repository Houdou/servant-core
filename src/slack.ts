/**
 * Slack client on the user's browser session: the `d` cookie is exchanged for a client token,
 * Web API calls are form POSTs, realtime events come over the client WebSocket.
 * The cookie and token stay inside this module; errors carry Slack's error code only.
 */
import type { Me, SlackMessage } from './intake.ts'

export const SLACK = {
  authUrl: 'https://app.slack.com/auth?app=client&response_type=json',
  wsBase: 'wss://wss-primary.slack.com/',
  origin: 'https://app.slack.com',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  agentVersion: '1792732050',
}

export type SlackState = 'connecting' | 'backfilling' | 'live' | 'offline' | 'dead'
export type SlackTeam = { teamId: string; teamName: string; teamDomain: string; userId: string }

export class SlackError extends Error {
  readonly code: string
  constructor(code: string) { super(`slack: ${code}`); this.code = code }
}

type Session = SlackTeam & { token: string; apiBase: string; cookie: string }

export type WsLike = {
  onopen: (() => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  send(s: string): void
  close(): void
}

export type SlackDeps = {
  cookie: string
  fetch?: typeof fetch
  ws?: (url: string, headers: Record<string, string>) => WsLike
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export const normalizeCookie = (c: string) => (/[+/=]/.test(c) && !/%[0-9A-Fa-f]{2}/.test(c) ? encodeURIComponent(c) : c)

/** thread_ts from a Slack permalink, which search results carry instead of a thread_ts field. */
export function threadTsOf(permalink: string | undefined): string | undefined {
  if (!permalink) return undefined
  try { return new URL(permalink).searchParams.get('thread_ts') ?? undefined } catch { return undefined }
}

const day = (ms: number) => new Date(ms - 86_400_000).toISOString().slice(0, 10)

/** The small grey line above every message servant-core posts, so readers can tell it from one typed by hand. */
export const AGENT_MARK = 'via servant-core'

/** A reply as Slack blocks: the agent mark as a context line, then the text in sections Slack accepts (3000 characters each). */
export function replyBlocks(text: string, mark = true): unknown[] {
  const parts: string[] = []
  for (let i = 0; i < text.length; i += 3000) parts.push(text.slice(i, i + 3000))
  return [...(mark ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: AGENT_MARK }] }] : []), ...parts.map(p => ({ type: 'section', text: { type: 'mrkdwn', text: p } }))]
}

/**
 * `@Name` written as plain text becomes a real mention when Name is exactly one known user's name; the longest
 * name wins, so `@Ada Lovelace (Eng)` is not cut short at `@Ada Lovelace`. Names shared by two people stay text.
 */
export function linkMentions(text: string, users: { id: string; name: string }[]): string {
  const count = new Map<string, number>()
  for (const u of users) if (u.name) count.set(u.name, (count.get(u.name) ?? 0) + 1)
  const named = users.filter(u => u.name && count.get(u.name) === 1 && /^[UW][A-Z0-9]+$/.test(u.id)).sort((a, b) => b.name.length - a.name.length)
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const hit = text[i] === '@' && text[i - 1] !== '<' ? named.find(u => text.startsWith(u.name, i + 1) && !/[\w]/.test(text[i + 1 + u.name.length] ?? '')) : undefined
    if (hit) { out += `<@${hit.id}>`; i += hit.name.length } else out += text[i]
  }
  return out
}

export function createSlackClient(deps: SlackDeps) {
  const f = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const cookie = normalizeCookie(deps.cookie)
  const headers = () => ({ Cookie: `d=${cookie}`, Origin: SLACK.origin, 'User-Agent': SLACK.userAgent })
  let session: Session | null = null

  /** Cookie → token for the first team in the session. A redirect means the cookie is no longer signed in. */
  async function signIn(): Promise<SlackTeam> {
    const r = await f(SLACK.authUrl, { headers: headers(), redirect: 'manual' })
    if (r.status >= 300 && r.status < 400) throw new SlackError('session_dead')
    if (!r.ok) throw new SlackError(`auth_http_${r.status}`)
    const body = await r.json() as { ok?: boolean; teams?: Record<string, { id: string; name: string; domain: string; url: string; user_id: string; token: string }> }
    const team = Object.values(body.teams ?? {})[0]
    if (!team?.token) throw new SlackError('session_dead')
    session = { teamId: team.id, teamName: team.name, teamDomain: team.domain, userId: team.user_id, token: team.token, apiBase: team.url, cookie }
    return { teamId: team.id, teamName: team.name, teamDomain: team.domain, userId: team.user_id }
  }

  async function call<T = Record<string, unknown>>(method: string, fields: Record<string, string | number | boolean> = {}): Promise<T> {
    if (!session) throw new SlackError('not_signed_in')
    if (!/^[a-zA-Z][a-zA-Z0-9_.]{1,100}$/.test(method)) throw new SlackError('bad_method')
    for (let attempt = 0; ; attempt++) {
      const form = new FormData()
      form.set('token', session.token)
      for (const [k, v] of Object.entries(fields)) form.set(k, String(v))
      const url = new URL(`api/${method}`, session.apiBase)
      url.searchParams.set('slack_route', session.teamId)
      const r = await f(url, { method: 'POST', headers: headers(), body: form })
      if (r.status === 429 && attempt < 3) { await sleep(1000 * Number(r.headers.get('retry-after') ?? 5)); continue }
      if (!r.ok) throw new SlackError(`http_${r.status}`)
      const body = await r.json() as { ok: boolean; error?: string }
      if (!body.ok) throw new SlackError(body.error === 'invalid_auth' || body.error === 'not_authed' ? 'session_dead' : String(body.error ?? 'unknown'))
      return body as T
    }
  }

  async function searchAll(query: string, max: number) {
    type Match = { channel?: { id: string }; ts: string; user?: string; text?: string; permalink?: string; type?: string }
    const out: Match[] = []
    for (let page = 1; out.length < max; page++) {
      const r = await call<{ messages: { matches: Match[]; paging?: { pages: number } } }>('search.messages', { query, count: 100, page, sort: 'timestamp', sort_dir: 'desc' })
      out.push(...r.messages.matches)
      if (page >= (r.messages.paging?.pages ?? 1)) break
    }
    return out.slice(0, max)
  }

  async function replies(channel: string, ts: string, oldest: number): Promise<SlackMessage[]> {
    const r = await call<{ messages: Omit<SlackMessage, 'type' | 'channel'>[] }>('conversations.replies', { channel, ts, oldest: (oldest / 1000).toFixed(6), limit: 200 })
    return r.messages.map(m => ({ ...m, type: 'message', channel }))
  }

  /** Latest message ts per DM / group DM, from the counts the Slack client shows badges with. */
  async function latestByDm(): Promise<Map<string, string>> {
    try {
      const r = await call<{ ims?: { id: string; latest?: string }[]; mpims?: { id: string; latest?: string }[] }>('client.counts', {})
      return new Map([...(r.ims ?? []), ...(r.mpims ?? [])].filter(c => c.latest).map(c => [c.id, c.latest!]))
    } catch (e) {
      if (e instanceof SlackError && e.code === 'session_dead') throw e
      const r = await call<{ channels: { id: string }[] }>('users.conversations', { types: 'im,mpim', limit: 200, exclude_archived: true })
      return new Map(r.channels.map(c => [c.id, '9999999999.000000']))
    }
  }

  /**
   * Every message for me since `since`, oldest first: threads I wrote in (whole thread), messages that mention me,
   * DMs with something newer than `since`, and replies in `watch` threads. Caps keep one run inside Slack's rate tiers.
   */
  async function backfill(since: number, o: { watch?: { channel: string; ts: string }[]; onProgress?: (done: number, total: number) => void } = {}): Promise<SlackMessage[]> {
    if (!session) throw new SlackError('not_signed_in')
    const me = session.userId
    const after = day(since)
    const byId = new Map<string, SlackMessage>()
    const keep = (m: SlackMessage) => { if (Number(m.ts) * 1000 >= since) byId.set(`${m.channel}:${m.ts}`, m) }

    const mine = await searchAll(`from:<@${me}> after:${after}`, 300)
    const mentions = await searchAll(`<@${me}> after:${after}`, 300)
    const dms = [...(await latestByDm())].filter(([, latest]) => Number(latest) * 1000 >= since).map(([id]) => id)

    const roots = new Map<string, { channel: string; ts: string }>()
    for (const w of o.watch ?? []) roots.set(`${w.channel}:${w.ts}`, w)
    for (const m of mine) {
      if (!m.channel?.id || m.channel.id.startsWith('D')) continue
      const root = threadTsOf(m.permalink) ?? m.ts
      roots.set(`${m.channel.id}:${root}`, { channel: m.channel.id, ts: root })
    }
    for (const m of mentions) {
      if (!m.channel?.id) continue
      keep({ type: 'message', channel: m.channel.id, ts: m.ts, user: m.user, text: m.text, thread_ts: threadTsOf(m.permalink) })
    }

    const jobs = [...roots.values()].map(r => () => replies(r.channel, r.ts, since))
    for (const id of dms.slice(0, 100)) {
      jobs.push(async () => {
        const r = await call<{ messages: Omit<SlackMessage, 'type' | 'channel'>[] }>('conversations.history', { channel: id, oldest: (since / 1000).toFixed(6), limit: 100 })
        return r.messages.map(m => ({ ...m, type: 'message' as const, channel: id }))
      })
    }
    let done = 0
    o.onProgress?.(done, jobs.length)
    for (const job of jobs) {
      try { for (const m of await job()) keep(m) } catch (e) { if (e instanceof SlackError && e.code === 'session_dead') throw e }
      o.onProgress?.(++done, jobs.length)
    }
    return [...byId.values()].sort((a, b) => Number(a.ts) - Number(b.ts))
  }

  /** Display names for users and channels, looked up once each. */
  async function names(kind: 'user' | 'channel', id: string): Promise<string | null> {
    try {
      if (kind === 'user' && id.startsWith('B')) {
        const r = await call<{ bot: { name?: string } }>('bots.info', { bot: id })
        return r.bot.name ?? null
      }
      if (kind === 'user') {
        const r = await call<{ user: { name: string; real_name?: string; profile?: { display_name?: string; real_name?: string } } }>('users.info', { user: id })
        return r.user.profile?.display_name || r.user.profile?.real_name || r.user.real_name || r.user.name
      }
      const r = await call<{ channel: { name?: string; is_im?: boolean; user?: string } }>('conversations.info', { channel: id })
      return r.channel.name ?? null
    } catch { return null }
  }

  /**
   * Realtime messages over the client WebSocket. Reconnects with backoff; `onReconnect` gets the time
   * of the last frame so the caller can catch up through `backfill`.
   */
  function listen(o: { onMessage: (m: SlackMessage) => void; onState: (s: SlackState) => void; onReconnect: (lastAt: number) => void }) {
    let ws: WsLike | null = null
    let stopped = false
    let attempt = 0
    let lastAt = now()
    let ping: ReturnType<typeof setInterval> | undefined
    let seq = 16385
    const create = deps.ws ?? ((url, h) => new (WebSocket as unknown as new (u: string, o: unknown) => WsLike)(url, { headers: h }))

    const open = () => {
      if (stopped || !session) return
      const startArgs = '?' + new URLSearchParams({ agent: 'client', org_wide_aware: 'true', agent_version: SLACK.agentVersion, cache_ts: '0', connect_only: 'true', ms_latest: 'true' })
      const q = new URLSearchParams({ token: session.token, sync_desync: '1', slack_client: 'desktop', start_args: startArgs, no_query_on_subscribe: '1', flannel: '3', lazy_channels: '1', gateway_server: `${session.teamId}-1`, batch_presence_aware: '1' })
      o.onState('connecting')
      const sock = create(`${SLACK.wsBase}?${q}`, headers())
      ws = sock
      sock.onmessage = e => {
        let frame: { type?: string; subtype?: string; channel?: string } & Record<string, unknown>
        try { frame = JSON.parse(String(e.data)) } catch { return }
        if (frame.type === 'hello') {
          if (attempt > 0) o.onReconnect(lastAt)
          attempt = 0
          o.onState('live')
        }
        lastAt = now()
        if (frame.type === 'message' && frame.channel) o.onMessage(frame as unknown as SlackMessage)
      }
      sock.onclose = () => {
        clearInterval(ping)
        if (ws !== sock || stopped) return
        o.onState('offline')
        const wait = Math.min(60_000, 1000 * 2 ** attempt++)
        setTimeout(open, wait)
      }
      sock.onerror = () => {}
      clearInterval(ping)
      ping = setInterval(() => { try { sock.send(JSON.stringify({ id: seq++, type: 'ping' })) } catch {} }, 10_000)
    }
    open()
    return () => { stopped = true; clearInterval(ping); ws?.close() }
  }

  const me = (): Me | null => (session ? { userId: session.userId, teamDomain: session.teamDomain } : null)
  const team = (): SlackTeam | null => (session ? { teamId: session.teamId, teamName: session.teamName, teamDomain: session.teamDomain, userId: session.userId } : null)

  /** Posts `text` as me inside a thread, or as a new message without one, under the agent mark. Returns the new message's ts. */
  async function post(channel: string, threadTs: string | undefined, text: string, mark = true): Promise<{ channel: string; ts: string }> {
    const r = await call<{ channel?: string; ts: string }>('chat.postMessage', { channel, ...(threadTs ? { thread_ts: threadTs } : {}), text, blocks: JSON.stringify(replyBlocks(text, mark)) })
    return { channel: r.channel ?? channel, ts: r.ts }
  }

  /** Puts the emoji `name` on one message as me. One that is already there counts as put on. */
  async function react(channel: string, ts: string, name: string): Promise<void> {
    try { await call('reactions.add', { channel, timestamp: ts, name }) } catch (e) { if (!(e instanceof SlackError && e.code === 'already_reacted')) throw e }
  }

  return { signIn, call, backfill, names, listen, me, team, post, react }
}

export type SlackClient = ReturnType<typeof createSlackClient>

export const CHANNEL_ID = /^[CDG][A-Z0-9]{2,30}$/
export const MESSAGE_TS = /^\d{9,11}\.\d{6}$/
export const EMOJI_NAME = /^[a-z0-9_+'-]{1,100}$/
