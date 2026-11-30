/**
 * Intake: Slack messages become Triggers on Threads. A message for me opens its Thread in the Inbox; marking the
 * Thread done takes it out until the next one. Deterministic; no model is involved.
 */
import type { Store } from './store.ts'

export type Source = 'slack'

export type SlackMessage = {
  type: 'message'
  channel: string
  ts: string
  user?: string
  bot_id?: string
  subtype?: string
  text?: string
  thread_ts?: string
  blocks?: unknown[]
  attachments?: unknown[]
}

export type Me = { userId: string; teamDomain: string }

export type Disposition = 'candidate' | 'mine' | 'not_for_me'

export type Trigger = {
  id: string
  source: Source
  externalId: string
  threadKey: string
  channelId: string
  actorId: string
  isBot: boolean
  text: string
  blocks?: unknown[]
  mentions: string[]
  /** It @-mentions me by name, or a person wrote it to me in a DM. */
  mentionsMe?: boolean
  /** `candidate` waits in the Inbox, `mine` I wrote, `not_for_me` is kept for context only. */
  disposition: Disposition
  url: string
  at: number
}

export type Thread = {
  id: string
  key: string
  source: Source
  channelId: string
  rootTs: string
  title: string
  url: string
  lastTriggerAt: number
  status: 'open' | 'done' | 'ignored'
  /** I wrote in it, so every later message in it is for me. */
  participated: boolean
  /** Only candidates after it wait in the Inbox. */
  routedAt?: number
}

/** A DM is one Thread; anywhere else a Thread is a root message and its replies. */
export const threadKeyOf = (m: Pick<SlackMessage, 'channel' | 'ts' | 'thread_ts'>) =>
  m.channel.startsWith('D') ? `slack:${m.channel}` : `slack:${m.channel}:${m.thread_ts ?? m.ts}`

export const permalink = (me: Me, channel: string, ts: string, threadTs?: string) =>
  `https://${me.teamDomain}.slack.com/archives/${channel}/p${ts.replace('.', '')}` + (threadTs && threadTs !== ts ? `?thread_ts=${threadTs}&cid=${channel}` : '')

const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g

export function mentionsOf(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map(m => m[1]))]
}

/** A Thread's title: its first words, without links, markup or mention syntax. */
export const titleOf = (text: string) => text.replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2').replace(/<[@#!][^|>]*\|([^>]+)>/g, '$1').replace(/<[^>]+>/g, '').replace(/https?:\/\/\S+/g, '').replace(/[*~`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)

/** Messages that are not someone talking: edits, deletions, joins and similar. */
const SKIP_SUBTYPES = new Set(['message_changed', 'message_deleted', 'channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'group_join', 'group_leave'])

/** For me: someone else wrote it and it @-mentions me, it is a DM to me, or it continues a thread I took part in. */
export function isForMe(t: Pick<Trigger, 'actorId' | 'mentions' | 'channelId'>, me: Me, participated: boolean): boolean {
  if (t.actorId === me.userId) return false
  if (t.mentions.includes(me.userId)) return true
  if (t.channelId.startsWith('D')) return true
  return participated
}

export function toTrigger(m: SlackMessage, me: Me, participated: boolean): Trigger | null {
  if (m.type !== 'message' || !m.channel || !m.ts) return null
  if (m.subtype && SKIP_SUBTYPES.has(m.subtype)) return null
  const text = m.text ?? ''
  const actorId = m.user ?? m.bot_id ?? 'unknown'
  const isBot = Boolean(m.bot_id) || m.subtype === 'bot_message' || actorId === 'USLACK'
  const mentions = mentionsOf(text)
  const base = { actorId, mentions, channelId: m.channel }
  return {
    id: `slack:${m.channel}:${m.ts}`,
    source: 'slack',
    externalId: `${m.channel}:${m.ts}`,
    threadKey: threadKeyOf(m),
    ...base,
    isBot,
    text,
    blocks: m.blocks ?? m.attachments,
    mentionsMe: mentions.includes(me.userId) || (m.channel.startsWith('D') && !isBot && actorId !== me.userId),
    disposition: actorId === me.userId ? 'mine' : isForMe(base, me, participated) ? 'candidate' : 'not_for_me',
    url: permalink(me, m.channel, m.ts, m.thread_ts),
    at: Math.round(Number(m.ts) * 1000),
  }
}

export type IngestResult = { trigger: Trigger; thread: Thread } | { duplicate: true } | { skipped: true }

/** Stores one Slack message once. My own message marks its Thread as one I took part in; a candidate opens it. */
export function ingest(store: Store, m: SlackMessage, me: Me): IngestResult {
  const prev = store.get<Thread>('threads', threadKeyOf(m))
  const t = toTrigger(m, me, prev?.participated ?? false)
  if (!t) return { skipped: true }
  if (store.get('triggers', t.id)) return { duplicate: true }
  const mine = t.disposition === 'mine'
  const thread: Thread = prev
    ? { ...prev, lastTriggerAt: Math.max(prev.lastTriggerAt, t.at), participated: prev.participated || mine }
    : {
        id: t.threadKey, key: t.threadKey, source: 'slack', channelId: t.channelId, rootTs: m.thread_ts ?? m.ts,
        title: titleOf(t.text) || t.channelId, url: t.url, lastTriggerAt: t.at, status: 'open', participated: mine,
      }
  if (t.disposition === 'candidate') thread.status = 'open'
  store.put('triggers', t)
  store.put('threads', thread)
  return { trigger: t, thread }
}

export type InboxItem = Thread & { pending: number; lastText: string; lastActor: string; mentionsMe: boolean }

/** One Thread as an Inbox row, or null when nothing on it waits. */
export function inboxItem(store: Store, key: string): InboxItem | null {
  const th = store.get<Thread>('threads', key)
  if (!th || th.status !== 'open') return null
  const pending = store.list<Trigger>('triggers', { field: 'threadKey', value: key }).filter(x => x.disposition === 'candidate' && x.at > (th.routedAt ?? 0))
  const last = pending.at(-1)
  return last ? { ...th, pending: pending.length, lastText: titleOf(last.text), lastActor: last.actorId, mentionsMe: pending.some(x => x.mentionsMe) } : null
}

/** One page of the Inbox, newest first. `mentionsMe` keeps only Threads where a waiting message @-mentions me. */
export function inbox(store: Store, o: { limit: number; before?: number; mentionsMe?: boolean }): { items: InboxItem[]; more: boolean } {
  const items: InboxItem[] = []
  let before = o.before
  for (;;) {
    const batch = store.page<Thread>('threads', { where: { field: 'status', value: 'open' }, order: 'lastTriggerAt', limit: o.limit * 2, before })
    for (const t of batch) {
      const item = inboxItem(store, t.key)
      if (item && (!o.mentionsMe || item.mentionsMe)) items.push(item)
      if (items.length > o.limit) return { items: items.slice(0, o.limit), more: true }
    }
    if (batch.length < o.limit * 2) return { items, more: false }
    before = batch.at(-1)!.lastTriggerAt
  }
}

/** Takes a Thread out of the Inbox; the next message for me opens it again. */
export function markDone(store: Store, key: string): Thread {
  const th = store.get<Thread>('threads', key)
  if (!th) throw new Error(`no thread ${key}`)
  return store.put<Thread>('threads', { ...th, status: 'done' })
}
