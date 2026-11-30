import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectCore } from './client.ts'
import { startDaemon, type CoreEvent } from './daemon.ts'
import { paths } from './paths.ts'
import { browserDir, BROWSERS } from './chrome-cookies.ts'
import { createSlackClient } from './slack.ts'
import { fakeSlack, fakeWs, fixtureProfile, NOW, ts, until } from './testing.ts'

/** A temp SERVANT_HOME and a temp user home with one Chrome profile signed in to Slack. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sc-'))
  const browserHome = join(root, 'user')
  fixtureProfile(browserDir(browserHome, BROWSERS[0]), 'Default', [{ host: '.slack.com', name: 'd', value: 'xoxd-fixture' }])
  const f = fakeSlack()
  const w = fakeWs()
  const cookies: string[] = []
  return {
    p: paths(join(root, 'home')), f, w, cookies,
    deps: {
      browserHome, now: () => NOW,
      readCookie: async () => 'xoxd-fixture',
      slackClient: (cookie: string) => { cookies.push(cookie); return createSlackClient({ cookie, fetch: f.fetch, ws: w.ws, now: () => NOW }) },
    },
  }
}

test('importing a profile syncs Slack; mentions reach subscribers and the Inbox; a post goes to its thread as me', async () => {
  const { p, f, w, cookies, deps } = setup()
  const d = await startDaemon({ p, ...deps })
  const events: CoreEvent[] = []
  const c = await connectCore(p, (m, e) => { if (m === 'event') events.push(e as unknown as CoreEvent) })
  try {
    assert.equal(statSync(p.sock).mode & 0o777, 0o600)
    assert.equal(statSync(p.home).mode & 0o777, 0o700)
    await c.call('subscribe')
    assert.deepEqual((await c.call<{ profiles: { id: string; hasSlack: boolean }[] }>('slack.profiles')).profiles.map(x => [x.id, x.hasSlack]), [['chrome/Default', true]])
    const st = await c.call<{ state: string; profile: string }>('slack.import', {})
    assert.equal(st.profile, 'chrome/Default')
    assert.deepEqual(cookies, ['xoxd-fixture'])
    assert.ok(!readFileSync(p.state, 'utf8').includes('xoxd'))
    await until(() => w.socks.length === 1)
    assert.equal(events.filter(e => e.type === 'trigger.received').length, 5)

    w.socks[0].push({ type: 'hello' })
    w.socks[0].push({ type: 'message', channel: 'C3', ts: ts(1), user: 'UB', text: '<@UME> deploy status?' })
    await until(() => events.filter(e => e.type === 'trigger.received').length === 6)
    const key = `slack:C3:${ts(1)}`
    assert.ok((await c.call<{ items: { key: string }[] }>('inbox.list', {})).items.some(i => i.key === key))
    await until(() => Boolean(d.store.get('users', 'UB')))

    const sent = await c.call<{ threadKey: string }>('slack.post', { threadKey: key, text: 'on it @name-UB' })
    assert.equal(sent.threadKey, key)
    const post = f.calls.find(x => x.method === 'chat.postMessage')!
    assert.deepEqual([post.fields.channel, post.fields.thread_ts, post.fields.text], ['C3', ts(1), 'on it <@UB>'])

    await c.call('thread.done', { threadKey: key })
    assert.ok(!(await c.call<{ items: { key: string }[] }>('inbox.list', {})).items.some(i => i.key === key))
    const th = await c.call<{ messages: { text: string; actorName: string | null }[] }>('thread.get', { threadKey: key })
    assert.deepEqual(th.messages.map(m => [m.text, m.actorName]), [['<@UME> deploy status?', 'name-UB']])

    await assert.rejects(c.call('slack.post', { channel: 'not a channel', text: 'x' }), /channel is missing or malformed/)
  } finally {
    c.close()
    await d.close()
  }

  // The next start reads the same profile again on its own.
  const again = await startDaemon({ p, ...deps })
  try {
    await again.ready
    assert.deepEqual(cookies, ['xoxd-fixture', 'xoxd-fixture'])
    assert.equal(again.status().profile, 'chrome/Default')
  } finally { await again.close() }
})

test('without an imported session the socket serves the store, and a second daemon on the same home is refused', async () => {
  const { p, deps } = setup()
  const d = await startDaemon({ p, ...deps })
  const c = await connectCore(p)
  try {
    assert.equal((await c.call<{ state: string }>('status')).state, 'off')
    assert.deepEqual(await c.call('inbox.list', {}), { items: [], more: false })
    await assert.rejects(c.call('slack.post', { channel: 'C0000000001', text: 'x' }), /Slack is not connected/)
    await assert.rejects(c.call('slack.import', { profile: 'chrome/Profile 9' }), /no browser profile/)
    await assert.rejects(startDaemon({ p, ...deps }), /already running/)
  } finally {
    c.close()
    await d.close()
  }
})
