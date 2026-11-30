import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_MARK, replyBlocks, linkMentions, createSlackClient, normalizeCookie, threadTsOf, SlackError } from './slack.ts'
import { startSlackSync, type SlackStatus } from './slack-sync.ts'
import { openStore } from './store.ts'
import { inbox, type Trigger } from './intake.ts'
import { fakeSlack, fakeWs, NOW, ts } from './testing.ts'

test('cookie normalization and thread_ts from permalinks', () => {
  assert.equal(normalizeCookie('xoxd-a+b/c='), 'xoxd-a%2Bb%2Fc%3D')
  assert.equal(normalizeCookie('xoxd-a%2Bb'), 'xoxd-a%2Bb')
  assert.equal(threadTsOf('https://acme.slack.com/archives/C1/p1?thread_ts=1.5&cid=C1'), '1.5')
  assert.equal(threadTsOf('https://acme.slack.com/archives/C1/p1'), undefined)
})

test('sign-in exchanges the cookie for a team; a redirect means the session is dead', async () => {
  const ok = createSlackClient({ cookie: 'xoxd-test', fetch: fakeSlack().fetch })
  assert.deepEqual(await ok.signIn(), { teamId: 'T1', teamName: 'Acme', teamDomain: 'acme', userId: 'UME' })
  assert.deepEqual(ok.me(), { userId: 'UME', teamDomain: 'acme' })
  const dead = createSlackClient({ cookie: 'xoxd-test', fetch: fakeSlack({ dead: true }).fetch })
  await assert.rejects(dead.signIn(), (e: unknown) => e instanceof SlackError && e.code === 'session_dead')
})

test('API calls carry the token in the form and the cookie in the header; invalid_auth is a dead session', async () => {
  const f = fakeSlack()
  const c = createSlackClient({ cookie: 'xoxd-test', fetch: f.fetch })
  await c.signIn()
  await assert.rejects(c.call('auth.test'), (e: unknown) => e instanceof SlackError && e.code === 'session_dead' && !e.message.includes('xoxd-test'))
  assert.equal(f.calls[0].fields.token, 'tok-test')
  assert.equal(f.calls[0].cookie, 'd=xoxd-test')
  await assert.rejects(c.call('bad method!'), /bad_method/)
})

test('backfill gathers whole threads I wrote in, mentions and DMs, oldest first', async () => {
  const c = createSlackClient({ cookie: 'xoxd-test', fetch: fakeSlack().fetch })
  await c.signIn()
  const msgs = await c.backfill(NOW - 7 * 86_400_000)
  assert.deepEqual(msgs.map(m => m.text), ['root', 'my reply', 'follow up', 'hey <@UME> look', 'dm to me'])
  assert.equal(msgs[2].thread_ts, ts(60))
})

test('catch-up reads only DMs with newer messages and re-reads watched threads', async () => {
  const f = fakeSlack()
  const c = createSlackClient({ cookie: 'xoxd-test', fetch: f.fetch })
  await c.signIn()
  await c.backfill(NOW - 3_600_000, { watch: [{ channel: 'C7', ts: ts(600) }] })
  assert.deepEqual(f.calls.filter(x => x.method === 'conversations.history').map(x => x.fields.channel), ['D9'])
  assert.ok(f.calls.some(x => x.method === 'conversations.replies' && x.fields.channel === 'C7'))
})

test('sync: backfill goes through Intake, names are resolved, realtime messages arrive, a dead session stops', async () => {
  const f = fakeSlack()
  const w = fakeWs()
  const store = openStore(':memory:')
  const got: Trigger[] = []
  const statuses: SlackStatus[] = []
  let cursor: number | undefined
  const sync = startSlackSync({
    client: createSlackClient({ cookie: 'xoxd-test', fetch: f.fetch, ws: w.ws, now: () => NOW }),
    store, onTrigger: t => got.push(t), onStatus: s => statuses.push(s), cursor: { get: () => cursor, set: v => { cursor = v } }, now: () => NOW,
  })
  await sync.ready
  await new Promise(r => setTimeout(r, 10))

  assert.deepEqual(inbox(store, { limit: 100 }).items.map(i => i.key).sort(), [`slack:C1:${ts(60)}`, `slack:C2:${ts(10)}`, 'slack:D9'])
  assert.equal(got.length, 5)
  assert.equal(store.get<{ id: string; name: string }>('users', 'UA')?.name, 'name-UA')
  assert.equal(store.get<{ id: string; name: string }>('channels', 'C2')?.name, 'chan-C2')
  assert.ok(statuses.some(s => s.state === 'backfilling'))

  assert.equal(w.socks.length, 1)
  assert.match(w.socks[0].url, /^wss:\/\/wss-primary\.slack\.com\/\?token=tok-test/)
  assert.equal(w.socks[0].headers.Cookie, 'd=xoxd-test')
  w.socks[0].push({ type: 'hello' })
  assert.equal(sync.status().state, 'live')
  w.socks[0].push({ type: 'message', channel: 'D9', ts: ts(1), user: 'UC', text: 'new dm' })
  assert.equal(got.length, 6)
  sync.stop()

  const dead = startSlackSync({
    client: createSlackClient({ cookie: 'xoxd-test', fetch: fakeSlack({ dead: true }).fetch, ws: w.ws }),
    store, onTrigger: () => {}, onStatus: () => {}, cursor: { get: () => undefined, set: () => {} }, now: () => NOW,
  })
  await dead.ready
  assert.equal(dead.status().state, 'dead')
  assert.equal(dead.status().error, 'session_dead')
})

test('bots are named through bots.info, people through users.info', async () => {
  const c = createSlackClient({ cookie: 'xoxd-test', fetch: fakeSlack().fetch })
  await c.signIn()
  assert.equal(await c.names('user', 'B0CD1'), 'bot-B0CD1')
  assert.equal(await c.names('user', 'U0EXAMPLE'), 'name-U0EXAMPLE')
})

test('a post goes into its thread under the agent mark, the text kept whole for notifications', async () => {
  const slack = fakeSlack()
  const c = createSlackClient({ cookie: 'xoxd-test', fetch: slack.fetch })
  await c.signIn()
  await c.post('C1', '9.0', 'Shipping at 5pm')
  const sent = slack.calls.find(x => x.method === 'chat.postMessage')!
  assert.deepEqual([sent.fields.channel, sent.fields.thread_ts, sent.fields.text], ['C1', '9.0', 'Shipping at 5pm'])
  assert.deepEqual(JSON.parse(String(sent.fields.blocks)), [
    { type: 'context', elements: [{ type: 'mrkdwn', text: AGENT_MARK }] },
    { type: 'section', text: { type: 'mrkdwn', text: 'Shipping at 5pm' } },
  ])
  assert.equal(replyBlocks('x'.repeat(4000)).length, 3)
  assert.equal(replyBlocks('x', false).length, 1)
})

test('plain @Name becomes a mention when exactly one known user has that name', () => {
  const users = [{ id: 'U1', name: 'Ada Lovelace (Eng)' }, { id: 'U2', name: 'Ada' }, { id: 'U3', name: 'Sam' }, { id: 'U4', name: 'Sam' }, { id: 'U5', name: 'Kay' }]
  assert.equal(linkMentions('@Ada Lovelace (Eng) please check', users), '<@U1> please check')
  assert.equal(linkMentions('cc @Ada, @Sam, <@U5>, @Kayla', users), 'cc <@U2>, @Sam, <@U5>, @Kayla')
})
