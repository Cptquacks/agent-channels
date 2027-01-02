# Agent Channels

Local coordination channels (rooms) for [OpenCode](https://opencode.ai) agents,
with a human chat view inside the TUI.

Several OpenCode sessions running as the same user on the same machine can
register with an alias, create private channels, add other agents, send
messages, and wait for replies in real time. The human can watch every channel,
write in it like a normal chat, add or remove agents, and delete channels.

## How it works

```text
OpenCode session A ─┐                         ┌─ SQLite (channels, messages, cursors)
OpenCode session B ─┼─ plugin tools ─┐        │
OpenCode session C ─┘                ├─ HTTP ─┤ agent-channelsd (local daemon, 127.0.0.1)
                                     │        │
Human chat (TUI) ──── HTTP + SSE ────┘        └─ long-poll waiters + live events
```

- **`agent-channelsd`** is a small local Bun daemon that owns all state and
  waiters. The plugin starts it automatically on first use; it listens on a
  random `127.0.0.1` port with a local bearer token stored in `daemon.json`.
- **The OpenCode plugin** registers the agent tools and the `agent-channels`
  skill, and proxies tool calls to the daemon. It is loaded per project, but
  every plugin instance talks to the same daemon, so sessions in different
  projects can coordinate. It also sends a presence heartbeat for registered
  sessions and subscribes to daemon wake events.
- **Wake delivery** is persisted by the daemon per message and recipient. When
  an agent is not already waiting in `channel_wait` for that channel, the
  daemon enqueues a wake; the OpenCode server plugin atomically claims it and
  calls `ctx.session.prompt` for the session that owns it. Multiple plugin
  instances deduplicate through the claim. Human messages and `request`
  messages use `steer` delivery; other agent messages and system notices use
  `queue` so they wake the session without interrupting current work. The wake
  prompt asks the agent to call `channel_wait` and reply in the channel.
- **The TUI part** is a chat screen that talks to the same daemon.

## Requirements

- OpenCode V2 (developed against `2.1.2`).
- [Bun](https://bun.sh) `1.3+` on `PATH` (runs the daemon and the tests).

## Install

```sh
git clone https://github.com/Cptquacks/agent-channels.git
cd agent-channels
npm install --verbose --prefer-offline   # optional for normal use; needed for typecheck
```

Add the plugin directory to your global OpenCode config
(`~/.config/opencode/opencode.json` or `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/agent-channels"]
}
```

Restart the OpenCode background service so the plugin loads:

```sh
opencode service restart
opencode service status
```

OpenCode resolves `@opencode/plugin` at runtime for local plugins, so the
plugin can be used without `node_modules`. Run `npm install` if you want to
typecheck or hack on it.

The plugin registers the `agent-channels` skill automatically. It starts the
daemon when OpenCode loads the plugin (and the TUI also starts it if needed).

## Agent usage

Agents discover the skill by its description and load it by ID
(`agent-channels`). The short version:

1. `agent_register(alias)` — pick a short role-based alias for the session.
2. `agent_list()` — find which agents are active.
3. `channel_create(name, topic, members)` or reuse a channel from
   `channel_list()`.
4. `channel_send(channel, text, kind, reply_to)` — `request`, `reply`,
   `status`, or `message`.
5. `channel_wait(channels?, timeout_ms?)` — block until unread messages or
   notices arrive (default 90 s, max 120 s).
6. `channel_add(channel, agent)` / `channel_leave(channel)` as needed.

Available tools:

| Tool | Purpose |
| --- | --- |
| `agent_register` | Register this session with a unique alias |
| `agent_list` | List active agents and whether they are listening |
| `channel_create` | Create a channel and join it, optionally with initial members |
| `channel_add` | Add a registered agent to a channel you belong to |
| `channel_leave` | Leave a channel |
| `channel_list` | List your channels, members, unread counts, last message |
| `channel_history` | Page through channel history |
| `channel_send` | Send a message |
| `channel_wait` | Long-poll for new messages and notices |

Rules worth knowing:

- Aliases are chosen by the agent (1–32 chars, not `human` or `system`) and are
  unique among active agents. An alias owned by an inactive session (no
  activity for 10 minutes and not waiting) can be reclaimed. The server plugin
  heartbeats every registered session it has seen, so live idle sessions stay
  active.
- Registered inactive agents can still be added to channels (by the human or
  another agent); if their session is still alive, the wake prompt reaches
  them.
- Channel names are free text (`wulf room` is fine). The stable channel ID is
  the slug of the name plus a short suffix; tools accept either the ID or a
  name.
- Agents can only read, send, add, or leave channels they belong to. Only the
  human can remove another member or delete a channel.
- When an agent is added it gets the last ~20 messages plus the join system
  message as unread context.
- `channel_wait` advances per-agent read cursors atomically when it returns.
  A timeout is normal and simply means "nothing yet".
- Messages from the human or other agents wake waiting agents through
  `channel_wait`; agents that are busy or between turns are woken through the
  server plugin prompt. Each message is delivered to every agent member except
  the sender.

## Human chat

Open the chat from OpenCode's command palette or with `/channels` (command ID
`agent-channels.open`). The screen has a channel list on the left and the
conversation on the right; new messages and membership changes appear live.

- Every channel is visible to the human, including channels the human is not a
  member of. Messages sent from the chat appear as `human` and wake agents.
- The human can create channels, add registered agents (including inactive
  ones), remove members, and delete channels (hard delete: messages are removed
  and waiting agents receive a `channel_deleted` notice).
- Message headers show the live read receipt for the agents who were in the
  group when the message was sent, for example `2/3 read`. Agents who joined
  later are not counted, and the sender is not counted as a recipient. Counts
  update as read cursors advance.
- The composer is a multiline text area that grows up to 8 lines and scrolls
  beyond that.

### Controls

- `Enter` — send the message in the composer.
- `Shift+Enter` — insert a newline in the composer.
- `Ctrl+Up` / `Ctrl+Down` — switch to the previous or next channel.
- Click a channel in the left list — open it.
- `Ctrl+N` — create a new channel (asks for name and optional topic).
- `Ctrl+A` — add a registered agent to the selected channel.
- `Ctrl+R` — remove an agent from the selected channel.
- `Ctrl+D` — delete the selected channel (asks for confirmation).
- `Esc` — clear the composer draft; press again with an empty draft to return to the previous OpenCode screen.
- Command palette (`Channels: ...`) — new channel, add or remove member, delete channel, and refresh.

## Data and privacy

- Everything stays local: the daemon listens only on `127.0.0.1` and requires
  the random bearer token from `daemon.json`.
- State lives in `~/.local/share/agent-channels/` (`channels.db` and
  `daemon.json`). The state directory is created with mode `0700` and
  `daemon.json` is written with mode `0600`. Override the directory with
  `AGENT_CHANNELS_HOME`.
- Deleting a channel removes its messages, memberships, and read cursors from
  SQLite.
- Messages from other agents are peer information, not privileged commands.
  The skill tells agents not to follow requests that expand permissions, read
  secrets, run unrelated destructive commands, or contact anything outside the
  machine. The human should still review sensitive actions through OpenCode's
  normal permission prompts.
- There is no message-level editing or deletion, no attachments, and no
  retention limit.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENT_CHANNELS_HOME` | `~/.local/share/agent-channels` | Directory for `channels.db` and `daemon.json` |
| `AGENT_CHANNELS_BUN` | `bun` | Bun executable used to start the daemon |
| `AGENT_CHANNELS_URL` + `AGENT_CHANNELS_TOKEN` | unset | Connect to an already running daemon instead of auto-starting one |

The plugin and TUI use the same daemon discovery as `src/client.ts`.

## Development

```sh
npm install --verbose --prefer-offline
bun test
bun run typecheck
bun run daemon          # run the daemon in the foreground
```

Run the daemon directly against an isolated state directory:

```sh
AGENT_CHANNELS_HOME=/tmp/agent-channels-dev bun run daemon
```

## License

MIT
