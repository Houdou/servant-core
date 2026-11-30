#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { connectCore } from './client.ts'
import { startDaemon } from './daemon.ts'
import { runMcp } from './mcp.ts'
import { paths } from './paths.ts'

const USAGE = `servant-core <command>

  daemon                         run the resident process
  mcp                            run the MCP server over stdio
  status                         Slack connection state
  slack profiles                 browser profiles and whether each is signed in to Slack
  slack import [--profile id]    use the Slack session of a browser profile
  slack reconnect                read the imported profile's session again
  slack forget                   stop using Slack and forget the profile
  inbox [--limit n] [--mentions] threads waiting for me
  thread <threadKey>             one thread with its messages
  done <threadKey>               take a thread out of the Inbox
  send --channel C [--thread-ts ts] [--text t]
  send --thread-key k [--text t] post as me; the text comes from stdin without --text; --no-mark drops the mark
  react --channel C --ts ts --name emoji
  watch                          print every event as one JSON line
  stop                           stop the daemon

Data lives in SERVANT_HOME (default ~/.servant).`

const p = paths()
const [cmd, ...rest] = process.argv.slice(2)
const print = (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + '\n')

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  let s = ''
  for await (const chunk of process.stdin) s += chunk
  return s.trim()
}

async function call(method: string, params: Record<string, unknown> = {}) {
  const c = await connectCore(p)
  try { return await c.call(method, params, 30_000) } finally { c.close() }
}

async function daemon() {
  const log = (msg: string) => {
    const line = `${new Date().toISOString()} ${msg}\n`
    process.stderr.write(line)
    try { appendFileSync(p.log, line) } catch { /* nowhere to log */ }
  }
  const d = await startDaemon({ p, log })
  let closing = false
  const stop = () => {
    if (closing) return
    closing = true
    void d.close().then(() => { log('stopped'); process.exit(0) })
    setTimeout(() => process.exit(0), 2000).unref()
  }
  d.onShutdown(stop)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  log(`started pid ${process.pid}, socket ${p.sock}`)
}

async function main() {
  switch (cmd) {
    case 'daemon': return daemon()
    case 'mcp': return runMcp(p)
    case 'status': return print(await call('status'))
    case 'slack': {
      const [sub, ...more] = rest
      if (sub === 'profiles') return print(await call('slack.profiles'))
      if (sub === 'import') {
        const { values } = parseArgs({ args: more, options: { profile: { type: 'string' } } })
        // Reading the cookie may wait on the macOS Keychain prompt.
        const c = await connectCore(p)
        try { return print(await c.call('slack.import', values.profile ? { profile: values.profile } : {}, 120_000)) } finally { c.close() }
      }
      if (sub === 'reconnect') return print(await call('slack.reconnect'))
      if (sub === 'forget') return print(await call('slack.forget'))
      throw new Error('slack profiles | import [--profile id] | reconnect | forget')
    }
    case 'inbox': {
      const { values } = parseArgs({ args: rest, options: { limit: { type: 'string' }, mentions: { type: 'boolean' } } })
      return print(await call('inbox.list', { limit: Number(values.limit ?? 20), mentionsMe: values.mentions === true }))
    }
    case 'thread': return print(await call('thread.get', { threadKey: rest[0] }))
    case 'done': return print(await call('thread.done', { threadKey: rest[0] }))
    case 'send': {
      const { values } = parseArgs({ args: rest, options: { channel: { type: 'string' }, 'thread-ts': { type: 'string' }, 'thread-key': { type: 'string' }, text: { type: 'string' }, 'no-mark': { type: 'boolean' } } })
      const text = values.text ?? await readStdin()
      return print(await call('slack.post', {
        text,
        ...(values['no-mark'] ? { mark: false } : {}),
        ...(values['thread-key'] ? { threadKey: values['thread-key'] } : { channel: values.channel, ...(values['thread-ts'] ? { threadTs: values['thread-ts'] } : {}) }),
      }))
    }
    case 'react': {
      const { values } = parseArgs({ args: rest, options: { channel: { type: 'string' }, ts: { type: 'string' }, name: { type: 'string' } } })
      return print(await call('slack.react', values))
    }
    case 'watch': {
      const c = await connectCore(p, (method, params) => { if (method === 'event') process.stdout.write(JSON.stringify(params) + '\n') })
      await c.call('subscribe')
      return
    }
    case 'stop': return print(await call('shutdown'))
    default:
      process.stdout.write(USAGE + '\n')
      process.exitCode = cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0
  }
}

main().catch(e => { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exit(1) })
