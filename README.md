# servant-core

A resident process that gives a coding agent your Slack inbox and outbox.

- **Signs in** with the Slack session of a browser profile you are already signed in with (Chrome or Arc on macOS).
- **Receives** the messages for you: it catches up on the last days, then follows Slack in realtime, and stores everything as Threads in a local SQLite database.
- **Keeps an Inbox**: Threads with a message for you (an @-mention, a DM, or a reply in a thread you wrote in) wait there until marked done.
- **Sends** messages and reactions as you, under a small `via servant-core` line so readers can tell them from ones you typed.
- **Exposes** all of it on a Unix socket (newline-delimited JSON-RPC), through a CLI, and as an MCP server for Claude Code or any MCP client.

It runs as one Node process with no UI. Your agent decides what to do with a message; servant-core carries messages in and out.

```
Slack ──session──▶ servant-core daemon ──▶ SQLite (Threads, messages)
                          │  ▲
               events ◀───┘  └─── slack.post / slack.react
                          │
        ┌─────────────────┼─────────────────┐
     CLI (hooks)     MCP server (stdio)   your process on the socket
```

## Requirements

- macOS
- Node.js 22.18 or later (TypeScript runs directly through Node's type stripping, and `node:sqlite` is built in)
- Chrome or Arc with a profile signed in to Slack in the browser (app.slack.com)

servant-core acts as you on Slack with your own browser session. Check that your workspace allows that before you point an agent at it.

## Run

```bash
git clone <this repo> servant-core
cd servant-core
npm install
npm link                       # optional: puts `servant-core` on PATH

servant-core daemon            # or: node src/cli.ts daemon, in its own terminal
servant-core slack profiles    # which browser profiles are signed in to Slack
servant-core slack import      # the only signed-in profile, or: --profile chrome/Default
```

### How the Slack session is imported

1. `slack profiles` lists the Chrome and Arc profiles and whether each holds a Slack session. It reads cookie host names only, no values.
2. `slack import` copies that profile's cookie database to a temp directory, reads the `d` cookie of `slack.com` and nothing else, and decrypts it with the browser's Safe Storage key from the macOS Keychain. macOS asks you to allow Keychain access the first time; choose Always Allow so later starts need no prompt.
3. The cookie stays in the daemon's memory and is never written to disk, logged or passed on the command line. The daemon remembers which profile it came from and reads it again on every start.
4. When the browser signs out of Slack, the session dies and `status` shows `dead`. Sign in again in the browser, then run `servant-core slack reconnect`.

If macOS refuses to read the browser profiles, give your terminal (or whatever runs the daemon) Full Disk Access. `servant-core slack forget` stops using Slack and forgets the profile.

### Data

Data lives in `SERVANT_HOME` (default `~/.servant`):

| File | What |
| --- | --- |
| `servant-core.sock` | the JSON-RPC socket, mode 0600 |
| `servant.db` | SQLite store |
| `servant-core-state.json` | the imported browser profile and the Slack sync point |
| `servant-core.log` | connection state changes, start and stop |

The directory is created with mode 0700, so only your OS user can reach the socket. Keep `SERVANT_HOME` short: a Unix socket path is limited to about 104 bytes. One daemon runs per directory; a second one refuses to start.

To keep it running, use whatever supervises your other processes (launchd, pm2).

## CLI

```bash
servant-core status                                   # Slack connection state, who you are, which profile
servant-core inbox --limit 20 [--mentions]            # Threads waiting for you
servant-core thread 'slack:C0123456789:1700000000.000100'
servant-core done   'slack:C0123456789:1700000000.000100'
servant-core send --channel C0123456789 --text 'Build finished'
servant-core send --thread-key 'slack:C0123456789:1700000000.000100' --text 'On it'
servant-core send --channel C0123456789 --text 'No mark on this one' --no-mark
echo 'multi-line text from stdin' | servant-core send --channel C0123456789
servant-core react --channel C0123456789 --ts 1700000000.000100 --name eyes
servant-core watch                                    # every event as one JSON line
servant-core stop
```

A **thread key** is `slack:<channel>:<root ts>` for a channel thread and `slack:<DM channel>` for a DM.

## Hook it into an agent

### Claude Code MCP

```bash
claude mcp add servant-core -- servant-core mcp
# without npm link:
claude mcp add servant-core -- node /path/to/servant-core/src/cli.ts mcp
```

Tools: `slack_status`, `inbox_list`, `thread_get`, `thread_done`, `slack_post`, `slack_react`.

### Claude Code hooks

A hook is a shell command, so it calls the CLI. For example, in `.claude/settings.json`, tell a channel when a session needs input:

```json
{
  "hooks": {
    "Notification": [
      { "hooks": [{ "type": "command", "command": "servant-core send --channel C0123456789 --text 'Claude Code is waiting for input'" }] }
    ]
  }
}
```

When the daemon is not running, the command exits 1 with a message on stderr, which Claude Code reports as a non-blocking hook error.

### Any process: the socket

Connect to `servant-core.sock` and write one JSON-RPC 2.0 request per line:

```json
{"jsonrpc":"2.0","id":1,"method":"subscribe"}
{"jsonrpc":"2.0","id":2,"method":"slack.post","params":{"threadKey":"slack:C0123456789:1700000000.000100","text":"Done"}}
```

| Method | Params | Result |
| --- | --- | --- |
| `ping` | | `{ pid, version }` |
| `status` | | `{ state, team, backfill, error, profile }`; `state` is `off`, `connecting`, `backfilling`, `live`, `offline` or `dead` |
| `subscribe` | | `{ status }`, then `event` notifications on this connection |
| `slack.profiles` | | `{ problem, profiles: [{ id, browser, name, hasSlack }] }` |
| `slack.import` | `profile?` | the status; without `profile`, the only profile signed in to Slack |
| `slack.reconnect` | | the status, after reading the imported profile again |
| `slack.forget` | | the status |
| `inbox.list` | `limit?`, `before?`, `mentionsMe?` | `{ items, more }`, newest first |
| `thread.get` | `threadKey`, `limit?` | `{ thread, channelName, messages }` |
| `thread.done` | `threadKey` | the Thread |
| `slack.post` | `text`, `mark?` (default `true`), and either `threadKey`, or `channel` with optional `threadTs` | `{ channel, ts, threadKey }` |
| `slack.react` | `name` and either `triggerId`, or `channel` with `ts` | `{ channel, ts, name }` |
| `shutdown` | | `true` |

Events arrive as `{"jsonrpc":"2.0","method":"event","params":{...}}`:

| `type` | Fields |
| --- | --- |
| `trigger.received` | `trigger` (the message; `disposition` is `candidate`, `mine` or `not_for_me`), `thread` |
| `thread.updated` | `thread` |
| `message.sent` | `channel`, `ts`, `threadKey` |
| `slack.status` | `status` |

`servant-core watch` prints the same `params` objects, one per line, so a shell loop or another program can follow them:

```bash
servant-core watch | while read -r ev; do
  echo "$ev" | jq -r 'select(.type == "trigger.received" and .trigger.disposition == "candidate") | .trigger.text'
done
```

## Which messages are for you

| Message | `disposition` | In the Inbox |
| --- | --- | --- |
| someone @-mentions you | `candidate` | yes |
| a DM to you | `candidate` | yes |
| a reply in a thread you wrote in | `candidate` | yes |
| written by you | `mine` | no |
| anything else that arrives | `not_for_me` | no, stored for context |

Every stored message is emitted as `trigger.received`, so a consumer can apply its own rules on top.

On start and after every reconnect the daemon catches up from its last sync point, at most 7 days back: threads you wrote in, messages that mention you, and DMs.

## Known gaps

- macOS only, Chrome and Arc only.
- Text only: no file uploads.
- One Slack workspace per daemon: the first team in the browser session.

## Develop

```bash
npm run typecheck
npm test
```

## License

[AGPL-3.0](./LICENSE). Programs that only talk to servant-core over its socket, CLI or MCP server are separate works; a modified servant-core, distributed or offered as a network service, is shared under the same license.
