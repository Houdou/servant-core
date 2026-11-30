import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from './store.ts'
import { inbox, ingest, markDone, toTrigger, type Me, type SlackMessage } from './intake.ts'

const me: Me = { userId: 'UME', teamDomain: 'acme' }
const msg = (o: Partial<SlackMessage>): SlackMessage => ({ type: 'message', channel: 'C1', ts: '1700000000.000100', user: 'U1', text: 'hi', ...o })

test('a mention, a DM and a reply in a thread I wrote in are candidates; my own messages are mine', () => {
  assert.equal(toTrigger(msg({ text: 'hey <@UME>' }), me, false)?.disposition, 'candidate')
  assert.equal(toTrigger(msg({ channel: 'D1' }), me, false)?.disposition, 'candidate')
  assert.equal(toTrigger(msg({ thread_ts: '1699999999.000100' }), me, true)?.disposition, 'candidate')
  assert.equal(toTrigger(msg({}), me, false)?.disposition, 'not_for_me')
  assert.equal(toTrigger(msg({ user: 'UME', text: '<@UME>' }), me, true)?.disposition, 'mine')
  assert.equal(toTrigger(msg({ channel: 'D1', bot_id: 'B9', user: undefined }), me, false)?.mentionsMe, false)
})

test('edits and joins are skipped', () => {
  assert.equal(toTrigger(msg({ subtype: 'message_changed' }), me, false), null)
  assert.equal(toTrigger(msg({ subtype: 'channel_join' }), me, false), null)
})

test('a message is stored once; its thread waits in the Inbox until done and opens again on the next one', () => {
  const s = openStore(':memory:')
  const m = msg({ text: '<@UME> can you look' })
  assert.ok('trigger' in ingest(s, m, me))
  assert.deepEqual(ingest(s, m, me), { duplicate: true })
  const page = inbox(s, { limit: 10 })
  assert.deepEqual(page.items.map(i => [i.key, i.lastText, i.mentionsMe]), [['slack:C1:1700000000.000100', 'can you look', true]])
  markDone(s, 'slack:C1:1700000000.000100')
  assert.equal(inbox(s, { limit: 10 }).items.length, 0)
  ingest(s, msg({ ts: '1700000005.000100', thread_ts: '1700000000.000100', text: 'ping <@UME>' }), me)
  assert.equal(inbox(s, { limit: 10 }).items.length, 1)
})

test('after I write in a thread, replies there wait for me', () => {
  const s = openStore(':memory:')
  ingest(s, msg({ text: 'not for me' }), me)
  assert.equal(inbox(s, { limit: 10 }).items.length, 0)
  ingest(s, msg({ ts: '1700000002.000100', thread_ts: '1700000000.000100', user: 'UME', text: 'on it' }), me)
  ingest(s, msg({ ts: '1700000009.000100', thread_ts: '1700000000.000100', text: 'thanks' }), me)
  assert.equal(inbox(s, { limit: 10 }).items[0].pending, 1)
  assert.equal(inbox(s, { limit: 10, mentionsMe: true }).items.length, 0)
})
