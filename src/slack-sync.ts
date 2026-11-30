/**
 * Keeps the store in step with Slack: catch up from the last sync point (at most 7 days back), then follow realtime
 * events, catching up again after every reconnect. Everything goes through Intake.
 */
import { ingest, type SlackMessage, type Thread, type Trigger } from './intake.ts'
import { SlackError, type SlackClient, type SlackState, type SlackTeam } from './slack.ts'
import type { Store } from './store.ts'

export const BACKFILL_WINDOW = 7 * 86_400_000
const OVERLAP = 5 * 60_000
/** Threads I took part in that were active this recently get their replies re-read on catch-up. */
const WATCH_WINDOW = 2 * 86_400_000

export type SlackStatus = { state: SlackState | 'off'; team: SlackTeam | null; backfill: { done: number; total: number } | null; error: string | null }

export type SlackSyncDeps = {
  client: SlackClient
  store: Store
  onTrigger: (t: Trigger, th: Thread) => void
  onStatus: (s: SlackStatus) => void
  cursor: { get(): number | undefined; set(at: number): void }
  now?: () => number
}

export function startSlackSync(d: SlackSyncDeps) {
  const now = d.now ?? Date.now
  let status: SlackStatus = { state: 'connecting', team: null, backfill: null, error: null }
  let stopListening: (() => void) | null = null
  let stopped = false
  const set = (p: Partial<SlackStatus>) => { status = { ...status, ...p }; d.onStatus(status) }

  const named = new Set<string>()
  async function name(kind: 'user' | 'channel', id: string) {
    const table = kind === 'user' ? 'users' : 'channels'
    if (named.has(id) || d.store.get(table, id)) return
    named.add(id)
    const n = await d.client.names(kind, id)
    if (n) d.store.put(table, { id, name: n })
  }

  function take(m: SlackMessage) {
    const me = d.client.me()
    if (!me || stopped) return
    const r = ingest(d.store, m, me)
    if (!('trigger' in r)) return
    d.cursor.set(Math.max(d.cursor.get() ?? 0, r.trigger.at))
    d.onTrigger(r.trigger, r.thread)
    if (/^[UWB][A-Z0-9]+$/.test(r.trigger.actorId)) void name('user', r.trigger.actorId)
    if (!r.trigger.channelId.startsWith('D')) void name('channel', r.trigger.channelId)
  }

  async function catchUp(from: number) {
    const since = Math.max(now() - BACKFILL_WINDOW, from - OVERLAP)
    set({ state: 'backfilling', backfill: { done: 0, total: 0 } })
    const watch = d.store.list<Thread>('threads')
      .filter(t => t.participated && !t.channelId.startsWith('D') && t.lastTriggerAt >= now() - WATCH_WINDOW)
      .map(t => ({ channel: t.channelId, ts: t.rootTs }))
    const msgs = await d.client.backfill(since, { watch, onProgress: (done, total) => set({ backfill: { done, total } }) })
    for (const m of msgs) take(m)
    d.cursor.set(Math.max(d.cursor.get() ?? 0, now() - OVERLAP))
    set({ backfill: null })
  }

  const fail = (e: unknown) => {
    const code = e instanceof SlackError ? e.code : 'network'
    set({ state: code === 'session_dead' ? 'dead' : 'offline', error: code, backfill: null })
    if (code === 'session_dead') stopListening?.()
  }

  async function run() {
    try {
      set({ team: await d.client.signIn(), error: null })
      await catchUp(d.cursor.get() ?? 0)
      if (stopped) return
      stopListening = d.client.listen({
        onMessage: take,
        onState: s => { if (status.state !== 'dead') set({ state: s }) },
        onReconnect: lastAt => { void catchUp(lastAt).then(() => set({ state: 'live' }), fail) },
      })
    } catch (e) { fail(e) }
  }

  const ready = run()
  return {
    status: () => status,
    ready,
    stop() { stopped = true; stopListening?.() },
  }
}
