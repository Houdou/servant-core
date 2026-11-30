import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { connectCore } from './client.ts'
import { VERSION } from './daemon.ts'
import type { Paths } from './paths.ts'
import type { RpcClient } from './rpc.ts'

/** The MCP server an agent starts over stdio; every tool is one call on the daemon's socket. */
export async function runMcp(p: Paths) {
  let core: RpcClient | null = null
  const client = async () => {
    core ??= await connectCore(p)
    return core
  }
  const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] })
  const fail = (e: unknown) => {
    if (e instanceof Error && /connection closed|not running/.test(e.message)) core = null
    return { ...text(e instanceof Error ? e.message : String(e)), isError: true as boolean }
  }
  const tool = (method: string) => async (args: Record<string, unknown>) => {
    try { return text(await (await client()).call(method, args, 30_000)) } catch (e) { return fail(e) }
  }

  const server = new McpServer({ name: 'servant-core', version: VERSION })

  server.registerTool('slack_status', {
    description: 'Whether servant-core is connected to Slack, as whom, in which workspace, and which browser profile the session came from.',
    inputSchema: {},
  }, tool('status'))

  server.registerTool('inbox_list', {
    description: 'Slack threads with messages waiting for me, newest first: messages that @-mention me, DMs to me, and replies in threads I wrote in. A thread leaves the Inbox when marked done with thread_done.',
    inputSchema: { limit: z.number().int().min(1).max(200).optional(), mentionsMe: z.boolean().optional().describe('only threads where a waiting message @-mentions me'), before: z.number().optional().describe('lastTriggerAt of the last item of the previous page') },
  }, tool('inbox.list'))

  server.registerTool('thread_get', {
    description: 'One Slack thread with its stored messages, oldest first.',
    inputSchema: { threadKey: z.string().min(1), limit: z.number().int().min(1).max(200).optional() },
  }, tool('thread.get'))

  server.registerTool('thread_done', {
    description: 'Take a thread out of the Inbox. A later message for me in it brings it back.',
    inputSchema: { threadKey: z.string().min(1) },
  }, tool('thread.done'))

  server.registerTool('slack_post', {
    description: 'Post a message as me, under a small "via servant-core" mark. Give threadKey to reply in a stored thread, or channel (and threadTs to reply in a thread). Text is Slack mrkdwn; a plain @Name of a known person becomes a mention.',
    inputSchema: {
      text: z.string().min(1).max(40_000),
      threadKey: z.string().min(1).optional(),
      channel: z.string().regex(/^[CDG][A-Z0-9]{2,30}$/).optional(),
      threadTs: z.string().regex(/^\d{9,11}\.\d{6}$/).optional(),
    },
  }, tool('slack.post'))

  server.registerTool('slack_react', {
    description: 'Put an emoji reaction on a message, by its triggerId from thread_get or by channel and ts.',
    inputSchema: {
      name: z.string().regex(/^[a-z0-9_+'-]{1,100}$/).describe('Emoji name without colons'),
      triggerId: z.string().min(1).optional(),
      channel: z.string().regex(/^[CDG][A-Z0-9]{2,30}$/).optional(),
      ts: z.string().regex(/^\d{9,11}\.\d{6}$/).optional(),
    },
  }, tool('slack.react'))

  await server.connect(new StdioServerTransport())
}
