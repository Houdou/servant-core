import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore, TABLES } from './store.ts'

test('every table takes a row and gives it back', () => {
  const s = openStore(':memory:')
  for (const t of TABLES) {
    s.put(t, { id: `${t}-1`, value: 1 })
    assert.deepEqual(s.get(t, `${t}-1`), { id: `${t}-1`, value: 1 })
  }
})

test('list filters on indexed fields and refuses others', () => {
  const s = openStore(':memory:')
  s.put('triggers', { id: 'a', threadKey: 'k1', at: 1 })
  s.put('triggers', { id: 'b', threadKey: 'k2', at: 2 })
  assert.deepEqual(s.list('triggers', { field: 'threadKey', value: 'k1' }).map(r => r.id), ['a'])
  assert.throws(() => s.list('triggers', { field: 'text', value: 'x' }), /not a queryable field/)
})

test('page reads newest first by a time field, before a bound', () => {
  const s = openStore(':memory:')
  for (const at of [1, 3, 2]) s.put('threads', { id: `t${at}`, status: 'open', lastTriggerAt: at })
  assert.deepEqual(s.page('threads', { where: { field: 'status', value: 'open' }, order: 'lastTriggerAt', limit: 10 }).map(r => r.id), ['t3', 't2', 't1'])
  assert.deepEqual(s.page('threads', { order: 'lastTriggerAt', limit: 10, before: 3 }).map(r => r.id), ['t2', 't1'])
})
