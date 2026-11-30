import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WsLike } from './slack.ts'

// Stand-ins for tests. No real browser data or Slack workspace is touched.

export const NOW = Date.UTC(2026, 10, 10, 12)
export const ts = (minAgo: number) => ((NOW - minAgo * 60_000) / 1000).toFixed(6)
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })

/** A fake Slack on a browser session: sign-in, search, replies, DM history, names, posting. Records the Web API calls. */
export function fakeSlack(o: { dead?: boolean } = {}) {
  const calls: { method: string; fields: Record<string, string>; cookie: string | null }[] = []
  const fetch: typeof globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const h = new Headers(init?.headers)
    if (url.hostname === 'app.slack.com') {
      if (o.dead) return new Response(null, { status: 302, headers: { location: 'https://slack.com/signin' } })
      return json({ ok: true, teams: { T1: { id: 'T1', name: 'Acme', domain: 'acme', url: 'https://acme.slack.com/', user_id: 'UME', token: 'tok-test' } } })
    }
    const method = url.pathname.replace('/api/', '')
    const fields = Object.fromEntries([...(init?.body as FormData).entries()].map(([k, v]) => [k, String(v)]))
    calls.push({ method, fields, cookie: h.get('cookie') })
    if (method === 'search.messages') {
      const matches = fields.query.startsWith('from:')
        ? [{ channel: { id: 'C1' }, ts: ts(30), user: 'UME', text: 'my reply', permalink: `https://acme.slack.com/archives/C1/p1?thread_ts=${ts(60)}&cid=C1` }]
        : [{ channel: { id: 'C2' }, ts: ts(10), user: 'UB', text: 'hey <@UME> look', permalink: 'https://acme.slack.com/archives/C2/p2' }]
      return json({ ok: true, messages: { matches, paging: { pages: 1 } } })
    }
    if (method === 'conversations.replies') return json({ ok: true, messages: [
      { ts: ts(60), user: 'UA', text: 'root' }, { ts: ts(30), user: 'UME', text: 'my reply', thread_ts: ts(60) }, { ts: ts(20), user: 'UA', text: 'follow up', thread_ts: ts(60) },
    ] })
    if (method === 'client.counts') return json({ ok: true, ims: [{ id: 'D9', latest: ts(5) }, { id: 'D8', latest: ts(60 * 24 * 30) }], mpims: [] })
    if (method === 'conversations.history') return json({ ok: true, messages: [{ ts: ts(5), user: 'UC', text: 'dm to me' }] })
    if (method === 'users.info') return json({ ok: true, user: { name: 'x', profile: { display_name: `name-${fields.user}` } } })
    if (method === 'chat.postMessage') return json({ ok: true, channel: fields.channel, ts: '1762776000.000100' })
    if (method === 'reactions.add') return json({ ok: true })
    if (method === 'bots.info') return json({ ok: true, bot: { name: `bot-${fields.bot}` } })
    if (method === 'conversations.info') return json({ ok: true, channel: { name: `chan-${fields.channel}` } })
    if (method === 'auth.test') return json({ ok: false, error: 'invalid_auth' })
    return json({ ok: false, error: 'unknown_method' })
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

export function fakeWs() {
  const socks: (WsLike & { url: string; headers: Record<string, string>; push(frame: unknown): void })[] = []
  const ws = (url: string, headers: Record<string, string>) => {
    const s = {
      url, headers, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.onclose?.() },
      push(frame: unknown) { s.onmessage?.({ data: JSON.stringify(frame) }) },
    } as WsLike & { url: string; headers: Record<string, string>; push(frame: unknown): void }
    socks.push(s)
    return s
  }
  return { ws, socks }
}

export const FIXTURE_PASSWORD = 'fixture-safe-storage-password'

/** A made-up Chromium profile with the given cookies, encrypted the way macOS Chrome does. */
export function fixtureProfile(base: string, dir: string, cookies: { host: string; name: string; value: string }[], version = 24) {
  const encrypt = (value: string, host: string) => {
    const key = pbkdf2Sync(FIXTURE_PASSWORD, 'saltysalt', 1003, 16, 'sha1')
    const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    const plain = version >= 24 ? Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)]) : Buffer.from(value)
    return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()])
  }
  mkdirSync(join(base, dir, 'Network'), { recursive: true })
  const db = new DatabaseSync(join(base, dir, 'Network', 'Cookies'))
  db.exec(`CREATE TABLE meta (key TEXT, value TEXT); CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, last_access_utc INTEGER)`)
  db.prepare(`INSERT INTO meta VALUES ('version', ?)`).run(String(version))
  for (const c of cookies) db.prepare(`INSERT INTO cookies VALUES (?, ?, '', ?, 1)`).run(c.host, c.name, encrypt(c.value, c.host))
  db.close()
}

export const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(r => setTimeout(r, 5))
  }
}
