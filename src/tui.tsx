import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { KeyEvent, TextareaRenderable } from "@opentui/core"
import { DaemonApiError, DaemonClient, subscribeDaemonEvents } from "./client.ts"
import type { AgentInfo, ChannelSummary, DaemonEvent, Message } from "./shared/types.ts"

const client = new DaemonClient()
const ROUTE_NAME = "agent-channels"
const MAX_COMPOSER_LINES = 8

type ConnectionState = "connecting" | "connected" | "reconnecting" | "error"
type OpenCodeRoute = ReturnType<ReturnType<typeof usePlugin>["ui"]["router"]["current"]>

let returnRoute: OpenCodeRoute | undefined

const AUTHOR_COLORS = ["#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7", "#7dcfff", "#f7768e", "#73daca"]

function authorColor(name: string): string {
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) | 0
  }
  return AUTHOR_COLORS[Math.abs(hash) % AUTHOR_COLORS.length] ?? AUTHOR_COLORS[0]!
}

function clock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

function errorText(error: unknown): string {
  if (error instanceof DaemonApiError) return `${error.message} (${error.code})`
  return error instanceof Error ? error.message : String(error)
}

function memberState(agent: AgentInfo | undefined): string {
  if (!agent) return "inactive"
  if (agent.listening) return "listening"
  return agent.active ? "active" : "inactive"
}

function truncate(value: string, length: number): string {
  if (value.length <= length) return value
  return `${value.slice(0, Math.max(0, length - 1))}…`
}

interface ReadReceipt {
  read: number
  total: number
}

function readReceipt(message: Message, channel: ChannelSummary): ReadReceipt {
  const senderAlias = message.from.kind === "agent" ? message.from.alias?.toLowerCase() : undefined
  const recipients = channel.members.filter((member) => {
    if (member.joinedAt > message.createdAt) return false
    if (senderAlias && member.alias.toLowerCase() === senderAlias) return false
    return true
  })
  return {
    read: recipients.filter((member) => member.lastReadSeq >= message.seq).length,
    total: recipients.length,
  }
}

function ChatScreen() {
  const context = usePlugin()
  const theme = context.theme

  const [channels, setChannels] = createSignal<ChannelSummary[]>([])
  const [agents, setAgents] = createSignal<AgentInfo[]>([])
  const [selectedID, setSelectedID] = createSignal<string>()
  const [messages, setMessages] = createSignal<Message[]>([])
  const [draft, setDraft] = createSignal("")
  const [composerHeight, setComposerHeight] = createSignal(1)
  const [sending, setSending] = createSignal(false)
  const [connection, setConnection] = createSignal<ConnectionState>("connecting")
  const [status, setStatus] = createSignal("Starting local channels…")
  const [dialogOpen, setDialogOpen] = createSignal(false)

  let input: TextareaRenderable | undefined
  let historyVersion = 0
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let markReadTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const selectedChannel = createMemo(() => channels().find((channel) => channel.id === selectedID()))
  const agentMap = createMemo(() => new Map(agents().map((agent) => [agent.alias, agent])))

  function toastError(error: unknown, title = "Agent Channels") {
    context.ui.toast.show({ title, message: errorText(error), variant: "error", duration: 6000 })
  }

  function toastSuccess(message: string) {
    context.ui.toast.show({ title: "Agent Channels", message, variant: "success", duration: 3000 })
  }

  function syncComposerHeight() {
    const el = input
    if (!el) return
    const lines = Math.max(el.virtualLineCount || 0, el.lineCount || 1)
    setComposerHeight(Math.max(1, Math.min(MAX_COMPOSER_LINES, lines)))
  }

  function clearComposer() {
    setDraft("")
    if (input && input.plainText.length > 0) input.setText("")
    setComposerHeight(1)
    queueMicrotask(() => input?.focus())
  }

  function handleComposerChange() {
    const el = input
    if (!el) return
    const value = el.plainText
    if (value.length > 16_000) {
      el.setText(value.slice(0, 16_000))
      return
    }
    setDraft(value)
    syncComposerHeight()
  }

  async function withDialog<T>(task: () => Promise<T>): Promise<T | undefined> {
    setDialogOpen(true)
    try {
      return await task()
    } catch (error) {
      toastError(error)
      return undefined
    } finally {
      setDialogOpen(false)
      queueMicrotask(() => input?.focus())
    }
  }

  function markRead(channel: ChannelSummary, seq = channel.lastSeq) {
    if (markReadTimer) clearTimeout(markReadTimer)
    markReadTimer = setTimeout(() => {
      const id = channel.id
      void client
        .humanMarkRead(id, seq)
        .then(() => {
          setChannels((current) =>
            current.map((item) => (item.id === id ? { ...item, unread: 0 } : item)),
          )
        })
        .catch(() => { })
    }, 180)
  }

  function upsertMessage(message: Message) {
    setMessages((current) => {
      if (current.some((item) => item.id === message.id)) return current
      return [...current, message].sort((left, right) => left.seq - right.seq).slice(-200)
    })
  }

  function clearSelection() {
    setSelectedID(undefined)
    setMessages([])
  }

  async function openChannel(channel: ChannelSummary, options: { mark?: boolean } = {}) {
    const version = ++historyVersion
    setSelectedID(channel.id)
    try {
      const detail = await client.humanHistory(channel.id, { limit: 200 })
      if (disposed || version !== historyVersion) return
      setMessages(detail.messages)
      setChannels((current) =>
        current.map((item) => (item.id === channel.id ? { ...item, ...detail.channel, unread: 0 } : item)),
      )
      if (options.mark !== false) markRead(detail.channel)
      setStatus("")
    } catch (error) {
      if (version !== historyVersion) return
      setMessages([])
      toastError(error, "Could not load channel")
    }
  }

  async function refreshChannels(options: { openSelected?: boolean } = {}) {
    const list = await client.humanListChannels()
    if (disposed) return
    setChannels(list)
    const current = selectedID()
    const stillThere = current ? list.find((channel) => channel.id === current) : undefined
    if (stillThere) {
      if (options.openSelected) await openChannel(stillThere)
      return
    }
    if (list[0]) {
      await openChannel(list[0])
      return
    }
    clearSelection()
  }

  async function refreshAgents() {
    const list = await client.humanListAgents(true)
    if (!disposed) setAgents(list)
  }

  async function refreshAll() {
    try {
      await Promise.all([refreshChannels({ openSelected: true }), refreshAgents()])
      if (!disposed) {
        setConnection("connected")
        setStatus("")
      }
    } catch (error) {
      if (disposed) return
      setConnection("error")
      setStatus(errorText(error))
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      if (disposed) return
      void refreshChannels({ openSelected: false }).catch((error) => {
        if (!disposed) setStatus(errorText(error))
      })
      void refreshAgents().catch(() => { })
    }, 120)
  }

  function onEvent(event: DaemonEvent) {
    if (disposed) return
    if (event.type === "message.created") {
      const data = event.data as { channelID?: string; message?: Message }
      if (data.channelID && data.message) {
        const message = data.message
        if (selectedID() === data.channelID) {
          upsertMessage(message)
          setChannels((current) =>
            current.map((channel) =>
              channel.id === data.channelID
                ? { ...channel, unread: 0, lastSeq: message.seq, lastMessage: message }
                : channel,
            ),
          )
          const channel = selectedChannel()
          if (channel) markRead({ ...channel, lastSeq: message.seq }, message.seq)
        }
        scheduleRefresh()
      }
      return
    }
    if (
      event.type === "channel.deleted" ||
      event.type === "channel.created" ||
      event.type === "channel.updated" ||
      event.type === "channel.read"
    ) {
      scheduleRefresh()
      return
    }
    if (event.type === "agent.updated" || event.type === "presence.updated") {
      const agent = event.data as AgentInfo | undefined
      if (agent?.alias) {
        setAgents((current) => {
          const next = current.filter((item) => item.alias !== agent.alias)
          next.push(agent)
          return next.sort((left, right) => left.alias.localeCompare(right.alias))
        })
      }
      scheduleRefresh()
    }
  }

  async function sendMessage(value: string) {
    const channel = selectedChannel()
    const text = value.trim()
    if (!channel || !text || sending()) return
    setSending(true)
    setStatus("")
    try {
      const message = await client.humanSendMessage(channel.id, { text })
      upsertMessage(message)
      setChannels((current) =>
        current.map((item) =>
          item.id === channel.id
            ? { ...item, unread: 0, lastSeq: message.seq, lastMessage: message }
            : item,
        ),
      )
      if (input?.plainText === value || draft() === value) {
        clearComposer()
      } else {
        input?.focus()
      }
      markRead({ ...channel, lastSeq: message.seq }, message.seq)
    } catch (error) {
      setStatus(errorText(error))
      toastError(error, "Message not sent")
    } finally {
      setSending(false)
    }
  }

  function moveChannel(direction: number) {
    const list = channels()
    if (list.length === 0) return
    const index = list.findIndex((channel) => channel.id === selectedID())
    const next = list[(index + direction + list.length) % list.length]
    if (next) void openChannel(next)
  }

  async function createChannelDialog() {
    if (dialogOpen()) return
    await withDialog(async () => {
      const name = await context.ui.dialog.prompt({
        title: "New channel",
        description: "A free-form name. Spaces are fine.",
        placeholder: "e.g. wulf room",
      })
      if (!name?.trim()) return
      const topic = await context.ui.dialog.prompt({
        title: "Channel topic",
        description: "Optional. What is this channel for?",
        placeholder: "e.g. Agree on the API contract",
      })
      const channel = await client.humanCreateChannel({
        name: name.trim(),
        topic: topic?.trim() || undefined,
      })
      await refreshChannels({ openSelected: false })
      await openChannel(channel)
      toastSuccess(`Created #${channel.name}`)
    })
  }

  async function addMemberDialog() {
    if (dialogOpen()) return
    const channel = selectedChannel()
    if (!channel) {
      context.ui.toast.show({ message: "Select a channel first.", variant: "warning" })
      return
    }
    await refreshAgents().catch(() => { })
    const candidates = agents().filter(
      (agent) => !channel.members.some((member) => member.alias === agent.alias),
    )
    if (candidates.length === 0) {
      context.ui.toast.show({
        title: "No agents available",
        message: "Other sessions must register with agent_register before you can add them.",
        variant: "warning",
        duration: 5000,
      })
      return
    }
    await withDialog(async () => {
      const alias = await context.ui.dialog.select({
        title: `Add a member to #${channel.name}`,
        placeholder: "Search registered agents…",
        options: candidates.map((agent) => ({
          title: agent.alias,
          value: agent.alias,
          description: agent.listening
            ? "listening for messages"
            : agent.active
              ? "active"
              : "inactive — wake may fail if the session is closed",
        })),
      })
      if (!alias) return
      await client.humanAddMember(channel.id, alias)
      await refreshChannels({ openSelected: true })
      await refreshAgents()
      toastSuccess(`Added ${alias} to #${channel.name}`)
    })
  }

  async function removeMemberDialog() {
    if (dialogOpen()) return
    const channel = selectedChannel()
    if (!channel) {
      context.ui.toast.show({ message: "Select a channel first.", variant: "warning" })
      return
    }
    if (channel.members.length === 0) {
      context.ui.toast.show({ message: "This channel has no agent members.", variant: "info" })
      return
    }
    await withDialog(async () => {
      const alias = await context.ui.dialog.select({
        title: `Remove a member from #${channel.name}`,
        options: channel.members.map((member) => ({
          title: member.alias,
          value: member.alias,
          description: member.listening ? "listening" : member.active ? "active" : "inactive",
        })),
      })
      if (!alias) return
      const confirmed = await context.ui.dialog.confirm({
        title: "Remove member",
        message: `Remove ${alias} from #${channel.name}? They will stop receiving messages from this channel.`,
        label: { confirm: "Remove" },
      })
      if (!confirmed) return
      await client.humanRemoveMember(channel.id, alias)
      await refreshChannels({ openSelected: true })
      await refreshAgents()
      toastSuccess(`Removed ${alias} from #${channel.name}`)
    })
  }

  async function deleteChannelDialog() {
    if (dialogOpen()) return
    const channel = selectedChannel()
    if (!channel) {
      context.ui.toast.show({ message: "Select a channel first.", variant: "warning" })
      return
    }
    await withDialog(async () => {
      const confirmed = await context.ui.dialog.confirm({
        title: "Delete channel",
        message: `Delete #${channel.name}? Every message is permanently removed, and waiting agents receive a deletion notice.`,
        label: { confirm: "Delete" },
      })
      if (!confirmed) return
      await client.humanDeleteChannel(channel.id)
      clearSelection()
      await refreshChannels({ openSelected: true })
      await refreshAgents()
      toastSuccess(`Deleted #${channel.name}`)
    })
  }

  function leaveChat() {
    const destination =
      returnRoute && !(returnRoute.type === "plugin" && returnRoute.name === ROUTE_NAME)
        ? returnRoute
        : ({ type: "home" } as const)
    context.ui.router.navigate(destination)
  }

  function handleEscape(event: KeyEvent) {
    if (event.name !== "escape" || dialogOpen()) return false
    event.preventDefault()
    event.stopPropagation()
    if (draft().length > 0 || (input?.plainText.length ?? 0) > 0) {
      clearComposer()
    } else {
      leaveChat()
    }
    return true
  }

  function handleComposerKey(event: KeyEvent) {
    if (event.ctrl && event.name === "up") {
      event.preventDefault()
      event.stopPropagation()
      moveChannel(-1)
      return
    }
    if (event.ctrl && event.name === "down") {
      event.preventDefault()
      event.stopPropagation()
      moveChannel(1)
      return
    }
    if (event.ctrl && event.name === "n") {
      event.preventDefault()
      event.stopPropagation()
      void createChannelDialog()
      return
    }
    if (event.ctrl && event.name === "a") {
      event.preventDefault()
      event.stopPropagation()
      void addMemberDialog()
      return
    }
    if (event.ctrl && event.name === "r") {
      event.preventDefault()
      event.stopPropagation()
      void removeMemberDialog()
      return
    }
    if (event.ctrl && event.name === "d") {
      event.preventDefault()
      event.stopPropagation()
      if (!dialogOpen()) void deleteChannelDialog()
      return
    }
    handleEscape(event)
  }

  function handleScreenKey(event: KeyEvent) {
    handleEscape(event)
  }

  onMount(() => {
    const controller = new AbortController()
    void refreshAll()
    void subscribeDaemonEvents({
      signal: controller.signal,
      onOpen: () => {
        if (disposed) return
        setConnection("connected")
        void refreshAll()
      },
      onError: () => {
        if (disposed) return
        setConnection("reconnecting")
        setStatus("Reconnecting to the local daemon…")
      },
      onEvent,
    })
    onCleanup(() => {
      disposed = true
      controller.abort()
      historyVersion += 1
      if (refreshTimer) clearTimeout(refreshTimer)
      if (markReadTimer) clearTimeout(markReadTimer)
    })
  })

  context.keymap.layer(() => ({
    mode: "global",
    priority: 100,
    commands: [
      {
        id: "agent-channels.new",
        title: "Channels: New channel",
        group: "Agent Channels",
        palette: true,
        bind: "ctrl+n",
        run: () => {
          if (dialogOpen()) return
          void createChannelDialog()
        },
      },
      {
        id: "agent-channels.add-member",
        title: "Channels: Add member",
        group: "Agent Channels",
        palette: true,
        bind: "ctrl+a",
        run: () => {
          if (dialogOpen()) return
          void addMemberDialog()
        },
      },
      {
        id: "agent-channels.remove-member",
        title: "Channels: Remove member",
        group: "Agent Channels",
        palette: true,
        bind: "ctrl+r",
        run: () => {
          if (dialogOpen()) return
          void removeMemberDialog()
        },
      },
      {
        id: "agent-channels.delete",
        title: "Channels: Delete channel",
        group: "Agent Channels",
        palette: true,
        bind: "ctrl+d",
        run: () => {
          if (dialogOpen()) return
          void deleteChannelDialog()
        },
      },
      {
        id: "agent-channels.refresh",
        title: "Channels: Refresh",
        group: "Agent Channels",
        palette: true,
        run: () => void refreshAll(),
      },
    ],
    bindings: [
      "agent-channels.new",
      "agent-channels.add-member",
      "agent-channels.remove-member",
      "agent-channels.delete",
    ],
  }))

  const connectionColor = () => {
    switch (connection()) {
      case "connected":
        return "#9ece6a"
      case "connecting":
        return "#e0af68"
      case "reconnecting":
        return "#e0af68"
      default:
        return "#f7768e"
    }
  }

  const footer = () =>
    "esc back · ctrl+↑/↓ channel · ctrl+n new chat · ctrl+a add agent · ctrl+r remove agent · ctrl+d delete room · enter send"

  return (
    <box
      width="100%"
      height="100%"
      flexDirection="column"
      backgroundColor={theme.background.base}
      onKeyDown={handleScreenKey}
    >
      <box flexGrow={1} flexDirection="row" minHeight={0}>
        <box
          width={31}
          flexShrink={0}
          flexDirection="column"
          borderStyle="rounded"
          borderColor={theme.border.base}
          backgroundColor={theme.background.raised.base}
          padding={1}
          minHeight={0}
        >
          <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
            <text fg={theme.text.base}>Channels</text>
            <text fg={theme.text.faint}>{channels().length}</text>
          </box>
          <scrollbox flexGrow={1} width="100%" minHeight={0} scrollY stickyScroll stickyStart="top">
            <For each={channels()}>
              {(channel) => {
                const selected = () => channel.id === selectedID()
                return (
                  <box
                    flexDirection="column"
                    paddingX={1}
                    paddingY={0}
                    marginBottom={1}
                    backgroundColor={selected() ? theme.background.raised.high : undefined}
                    onMouseDown={() => void openChannel(channel)}
                  >
                    <text fg={selected() ? theme.text.base : theme.text.muted} wrapMode="none" truncate>
                      {selected() ? "▸ " : "  "}
                      {truncate(channel.name, 21)}
                    </text>
                    <box flexDirection="row" justifyContent="space-between">
                      <text fg={theme.text.faint}>
                        {channel.members.length} member{channel.members.length === 1 ? "" : "s"}
                      </text>
                      <Show when={channel.unread > 0}>
                        <text fg="#f7768e">{channel.unread} new</text>
                      </Show>
                    </box>
                  </box>
                )
              }}
            </For>
          </scrollbox>
          <box flexDirection="column" marginTop={1}>
            <text fg={theme.text.faint}>human · administrator</text>
          </box>
        </box>

        <box flexGrow={1} flexDirection="column" paddingLeft={0} minWidth={0} minHeight={0}>
          <Show
            when={selectedChannel()}
            fallback={
              <box
                flexGrow={1}
                alignItems="center"
                justifyContent="center"
                flexDirection="column"
                focusable
                focused={!dialogOpen()}
                onKeyDown={handleScreenKey}
              >
                <text fg={theme.text.muted}>No channel selected</text>
                <text fg={theme.text.faint}>Press ctrl+n to create the first channel.</text>
                <text fg={theme.text.faint}>Press esc to go back.</text>
              </box>
            }
          >
            {(channelAccessor) => {
              const channel = channelAccessor()
              return (
                <>
                  <box
                    flexDirection="row"
                    border={["bottom"]}
                    borderColor={theme.border.base}
                    padding={1}
                    paddingY={0.5}
                  >
                    <box flexDirection="row" justifyContent="center">
                      <text fg={theme.text.base} wrapMode="none" truncate>
                        {channel.name} <br />
                      </text>
                      <text fg={theme.text.faint}>
                        #{channel.id} <br />
                      </text>
                    </box>
                    {/*<Show when={channel.topic}>
                      <text fg={theme.text.muted} wrapMode="word">
                        {channel.topic}
                        <br />
                      </text>
                    </Show>*/}
                    <box>
                      <text
                        fg={
                          channel.members.length === 0
                            ? theme.text.base
                            : theme.text.faint
                        }
                        wrapMode="none"
                      >
                        {
                          channel.members.length === 0
                            ? "ctrl+a to add your first agents"
                            : `members: ${channel.members.length}`
                        }
                        {/*channel.members.length === 0
                        ? "(none)"
                        : channel.members
                          .map((member) => {
                            const state = memberState(agentMap().get(member.alias))
                            return `${member.alias} (${state})`
                          })
                          .join(", ")*/}
                      </text>
                    </box>
                  </box>

                  <scrollbox
                    flexGrow={1}
                    width="100%"
                    maxHeight="100%"
                    scrollY
                    stickyScroll
                    stickyStart="bottom"
                    focused={false}
                    padding={1}
                  >
                    <box flexDirection="column">
                      <Show
                        when={messages().length > 0}
                        fallback={
                          <box paddingY={2}>
                            <text fg={theme.text.faint}>
                              No messages yet. Write to the agents below, or wait for them to join.
                            </text>
                          </box>
                        }
                      >
                        <For each={messages()}>
                          {(message) => {
                            const own = message.from.kind === "human"
                            const system = message.from.kind === "system"
                            const replyTarget = message.replyTo
                              ? messages().find((item) => item.id === message.replyTo)
                              : undefined
                            const meta = createMemo(() => {
                              const receipt = readReceipt(message, channelAccessor())
                              const parts: string[] = []
                              if (message.kind !== "system") parts.push(message.kind)
                              if (receipt.total > 0) parts.push(`${receipt.read}/${receipt.total} read`)
                              return parts.length > 0 ? `· ${parts.join(" · ")}` : ""
                            })
                            return (
                              <box flexDirection="column" marginBottom={1}>
                                <box flexDirection="row" gap={1}>
                                  <text fg={theme.text.faint} wrapMode="none" truncate>
                                    {clock(message.createdAt)}
                                  </text>
                                  <text
                                    fg={system ? theme.text.faint : own ? "#7dcfff" : authorColor(message.from.name)}
                                    wrapMode="none"
                                    truncate
                                  >
                                    {message.from.name}
                                  </text>
                                  <text fg={theme.text.faint} wrapMode="none" truncate>
                                    {meta()}
                                  </text>
                                </box>
                                <Show when={replyTarget}>
                                  {(target) => (
                                    <text fg={theme.text.faint} wrapMode="none" truncate>
                                      ↳ replying to {target().from.name}: {truncate(target().text.replace(/\s+/g, " "), 70)}
                                    </text>
                                  )}
                                </Show>
                                <For each={message.text.split(/\r?\n/)}>
                                  {(line) => (
                                    <text fg={system ? theme.text.faint : theme.text.base} wrapMode="word">
                                      {line || " "}
                                    </text>
                                  )}
                                </For>
                              </box>
                            )
                          }}
                        </For>
                      </Show>
                    </box>
                  </scrollbox>

                  <box
                    flexDirection="column"
                    flexGrow={1}
                    border={["top"]}
                    maxWidth="100%"
                    borderColor={theme.border.base}
                    padding={1}
                    overflow="scroll"
                  >
                    <textarea
                      ref={input}
                      maxWidth="100%"
                      padding={1}
                      height={composerHeight()}
                      minHeight={1}
                      maxHeight={MAX_COMPOSER_LINES}
                      keyBindings={[
                        { name: "return", action: "submit" },
                        { name: "kpenter", action: "submit" },
                        { name: "linefeed", action: "submit" },
                        { name: "return", shift: true, action: "newline" },
                        { name: "kpenter", shift: true, action: "newline" },
                        { name: "linefeed", shift: true, action: "newline" },
                      ]}
                      onContentChange={() => handleComposerChange()}
                      onSubmit={() => void sendMessage(input?.plainText ?? draft())}
                      onKeyDown={handleComposerKey}
                      onSizeChange={() => syncComposerHeight()}
                      focused={!dialogOpen()}
                      placeholder={sending() ? "Sending…" : `Write in ${channel.name}… (shift+enter newline)`}
                      textColor={theme.text.base}
                      backgroundColor={theme.background.raised.base}
                      focusedBackgroundColor={theme.background.raised.high}
                      cursorColor={theme.text.base}
                      wrapMode="word"
                    />
                    <box flexDirection="row" justifyContent="space-between">
                      <text fg={status() ? "#f7768e" : theme.text.faint} wrapMode="none" truncate>
                        {status() || footer()}
                      </text>
                      <box flexDirection="row">
                        <text fg={connectionColor()}>●</text>
                        <text fg={theme.text.faint}>
                          {" "}
                          {connection() === "connected" ? "live" : connection()}
                        </text>
                      </box>
                    </box>
                  </box>
                </>
              )
            }}
          </Show>
        </box>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "agent-channels.tui",
  setup(context) {
    const unregisterRoute = context.ui.router.register({
      name: ROUTE_NAME,
      render: () => <ChatScreen />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "agent-channels.open",
          title: "Channels: Open chat",
          description: "Open the Agent Channels human chat.",
          group: "Agent Channels",
          palette: true,
          slash: { name: "channels" },
          run: () => {
            const current = context.ui.router.current()
            if (current.type !== "plugin" || current.name !== ROUTE_NAME) {
              returnRoute = current
            }
            context.ui.router.navigate({ type: "plugin", name: ROUTE_NAME })
          },
        },
      ],
    }))

    return unregisterRoute
  },
})
