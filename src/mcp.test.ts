import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startDaemon } from './daemon.ts'
import { paths } from './paths.ts'

test('the MCP server lists its tools and reaches the daemon', { timeout: 30_000 }, async () => {
  const home = join(mkdtempSync(join(tmpdir(), 'sc-')), 'home')
  const d = await startDaemon({ p: paths(home), browserHome: join(home, '..', 'user') })
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, 'cli.ts'), 'mcp'], env: { ...process.env as Record<string, string>, SERVANT_HOME: home } }))
  try {
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['inbox_list', 'slack_post', 'slack_react', 'slack_status', 'thread_done', 'thread_get'])
    const inbox = await client.callTool({ name: 'inbox_list', arguments: {} }) as { content: { text: string }[] }
    assert.deepEqual(JSON.parse(inbox.content[0].text), { items: [], more: false })
    const post = await client.callTool({ name: 'slack_post', arguments: { channel: 'C0000000001', text: 'x' } }) as { isError?: boolean; content: { text: string }[] }
    assert.equal(post.isError, true)
    assert.match(post.content[0].text, /Slack is not connected/)
  } finally {
    await client.close()
    await d.close()
  }
})
