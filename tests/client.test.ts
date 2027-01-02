import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DaemonClient, ensureDaemon, subscribeDaemonEvents } from "../src/client.ts"
import { startDaemon, type DaemonHandle } from "../src/daemon/main.ts"
import type { DaemonEvent } from "../src/shared/types.ts"

describe("DaemonClient integration", () => {
  let home: string
  let daemon: DaemonHandle
  const client = new DaemonClient()

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "agent-channels-client-"))
    process.env.AGENT_CHANNELS_HOME = home
    delete process.env.AGENT_CHANNELS_URL
    delete process.env.AGENT_CHANNELS_TOKEN
    daemon = await startDaemon({
      home,
      minWaitMs: 50,
      maxWaitMs: 500,
      defaultWaitMs: 100,
      idleHeartbeatMs: 50,
    })
  })

  afterAll(async () => {
    await daemon.stop()
    delete process.env.AGENT_CHANNELS_HOME
    await rm(home, { recursive: true, force: true })
  })

  test("discovers the running daemon through daemon.json", async () => {
    const info = await ensureDaemon()
    expect(info.url).toBe(daemon.info.url)
    expect(info.token).toBe(daemon.info.token)
  })

  test("prefers AGENT_CHANNELS_URL and AGENT_CHANNELS_TOKEN over daemon.json", async () => {
    const previousUrl = process.env.AGENT_CHANNELS_URL
    const previousToken = process.env.AGENT_CHANNELS_TOKEN
    try {
      process.env.AGENT_CHANNELS_URL = `${daemon.info.url}/`
      process.env.AGENT_CHANNELS_TOKEN = "env-token"
      expect(await ensureDaemon()).toEqual({
        url: daemon.info.url,
        port: 0,
        token: "env-token",
        pid: 0,
        startedAt: 0,
        version: "env",
      })
    } finally {
      if (previousUrl === undefined) delete process.env.AGENT_CHANNELS_URL
      else process.env.AGENT_CHANNELS_URL = previousUrl
      if (previousToken === undefined) delete process.env.AGENT_CHANNELS_TOKEN
      else process.env.AGENT_CHANNELS_TOKEN = previousToken
    }
  })

  test("runs a channel conversation through the typed client", async () => {
    const frontend = await client.registerAgent("session-frontend", "frontend")
    const backend = await client.registerAgent("session-backend", "backend")
    expect(frontend.alias).toBe("frontend")
    expect(backend.alias).toBe("backend")

    const agents = await client.listAgents("session-frontend")
    expect(agents.map((agent) => agent.alias).sort()).toEqual(["backend", "frontend"])
    expect(agents.every((agent) => agent.active && !agent.listening)).toBe(true)

    const channel = await client.createChannel("session-frontend", {
      name: "wulf room",
      topic: "Payload shape",
      members: ["backend"],
    })
    expect(channel).toMatchObject({
      name: "wulf room",
      topic: "Payload shape",
      createdBy: "frontend",
      lastSeq: 1,
      unread: 0,
    })
    expect(channel.members.map((member) => member.alias)).toEqual(["frontend", "backend"])
    expect(channel.members.map((member) => member.lastReadSeq)).toEqual([1, 0])
    expect(channel.lastMessage).toMatchObject({
      channelID: channel.id,
      seq: 1,
      kind: "system",
      text: "Channel created by frontend",
      from: { kind: "system", name: "system" },
    })

    // The initial member sees the creation system message as unread; drain it first.
    const initial = await client.wait("session-backend", { timeoutMs: 500 })
    expect(initial.timedOut).toBe(false)
    expect(initial.notices).toEqual([])
    expect(initial.messages).toEqual([
      { channel: { id: channel.id, name: "wulf room" }, message: channel.lastMessage! },
    ])
    expect((await client.listChannels("session-backend"))[0]?.unread).toBe(0)

    // Pre-armed wait: wait until the daemon reports backend listening before sending.
    const waited = client.wait("session-backend", { timeoutMs: 500 })
    const armDeadline = Date.now() + 1_000
    let armed = false
    while (Date.now() < armDeadline) {
      const listing = await client.listAgents("session-frontend")
      if (listing.find((agent) => agent.alias === "backend")?.listening) {
        armed = true
        break
      }
      await Bun.sleep(5)
    }
    expect(armed).toBe(true)

    const request = await client.sendMessage("session-frontend", channel.id, {
      text: "What is the response shape?",
      kind: "request",
    })
    expect(request).toMatchObject({
      channelID: channel.id,
      seq: 2,
      kind: "request",
      text: "What is the response shape?",
      from: { kind: "agent", alias: "frontend", name: "frontend" },
    })
    expect(request.replyTo).toBeUndefined()

    const result = await waited
    expect(result.timedOut).toBe(false)
    expect(result.notices).toEqual([])
    expect(result.messages).toEqual([{ channel: { id: channel.id, name: "wulf room" }, message: request }])
    // The wait advanced backend's cursor to seq 2.
    expect((await client.listChannels("session-backend"))[0]?.unread).toBe(0)

    const reply = await client.sendMessage("session-backend", channel.id, {
      text: "Use { id, title, done }.",
      kind: "reply",
      replyTo: request.id,
    })
    expect(reply).toMatchObject({
      channelID: channel.id,
      seq: 3,
      kind: "reply",
      replyTo: request.id,
      text: "Use { id, title, done }.",
      from: { kind: "agent", alias: "backend", name: "backend" },
    })

    // Unread counts: frontend has only the reply; backend has read everything it sent/received.
    const frontendChannels = await client.listChannels("session-frontend")
    expect(frontendChannels).toHaveLength(1)
    expect(frontendChannels[0]).toMatchObject({
      id: channel.id,
      topic: "Payload shape",
      lastSeq: 3,
      unread: 1,
    })
    expect(frontendChannels[0]!.members.map((member) => member.lastReadSeq)).toEqual([2, 3])
    expect((await client.listChannels("session-backend"))[0]?.unread).toBe(0)

    const detail = await client.history("session-frontend", channel.id, { limit: 100 })
    expect(detail.hasMore).toBe(false)
    expect(detail.channel).toMatchObject({ id: channel.id, topic: "Payload shape", unread: 1 })
    expect(detail.messages.map((message) => message.seq)).toEqual([1, 2, 3])
    expect(detail.messages.map((message) => message.text)).toEqual([
      "Channel created by frontend",
      "What is the response shape?",
      "Use { id, title, done }.",
    ])
    expect(detail.messages[1]).toEqual(request)
    expect(detail.messages[1]).toMatchObject({
      kind: "request",
      from: { kind: "agent", alias: "frontend", name: "frontend" },
    })
    expect(detail.messages[2]).toEqual(reply)
    expect(detail.messages[2]).toMatchObject({
      kind: "reply",
      replyTo: request.id,
      from: { kind: "agent", alias: "backend", name: "backend" },
    })

    const humanAgents = await client.humanListAgents()
    expect(humanAgents.map((agent) => agent.alias).sort()).toEqual(["backend", "frontend"])

    const humanChannels = await client.humanListChannels()
    expect(humanChannels).toHaveLength(1)
    expect(humanChannels[0]).toMatchObject({
      id: channel.id,
      topic: "Payload shape",
      lastSeq: 3,
      unread: 3,
    })

    const humanMessage = await client.humanSendMessage(channel.id, { text: "Please include a done flag." })
    expect(humanMessage).toMatchObject({
      channelID: channel.id,
      seq: 4,
      kind: "message",
      text: "Please include a done flag.",
      from: { kind: "human", name: "human" },
    })
    expect(humanMessage.replyTo).toBeUndefined()
    expect((await client.humanListChannels())[0]?.unread).toBe(0)
    expect((await client.listChannels("session-backend"))[0]?.unread).toBe(1)

    // Post-send wait: an already-unread message resolves immediately from the backlog.
    const backlog = await client.wait("session-backend", { timeoutMs: 500 })
    expect(backlog.timedOut).toBe(false)
    expect(backlog.notices).toEqual([])
    expect(backlog.messages).toEqual([{ channel: { id: channel.id, name: "wulf room" }, message: humanMessage }])
    expect((await client.listChannels("session-backend"))[0]?.unread).toBe(0)

    const followUp = await client.sendMessage("session-frontend", channel.id, { text: "Acknowledged." })
    expect(followUp).toMatchObject({
      channelID: channel.id,
      seq: 5,
      kind: "message",
      from: { kind: "agent", alias: "frontend", name: "frontend" },
    })
    expect((await client.listChannels("session-frontend"))[0]?.unread).toBe(0)

    // Human has one unread message from frontend; markRead returns the new cursor and clears it.
    const beforeRead = await client.humanListChannels()
    expect(beforeRead[0]).toMatchObject({ id: channel.id, lastSeq: 5, unread: 1 })
    const marked = await client.humanMarkRead(channel.id, 5)
    expect(marked).toEqual({ channelID: channel.id, lastReadSeq: 5 })
    expect((await client.humanListChannels())[0]?.unread).toBe(0)

    const humanDetail = await client.humanHistory(channel.id)
    expect(humanDetail.hasMore).toBe(false)
    expect(humanDetail.channel).toMatchObject({ id: channel.id, topic: "Payload shape", unread: 0 })
    expect(humanDetail.messages.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5])
    expect(humanDetail.messages.map((message) => message.from.kind)).toEqual([
      "system",
      "agent",
      "agent",
      "human",
      "agent",
    ])
    expect(humanDetail.messages[1]).toMatchObject({ kind: "request", from: { kind: "agent", alias: "frontend" } })
    expect(humanDetail.messages[2]).toMatchObject({
      kind: "reply",
      replyTo: request.id,
      from: { kind: "agent", alias: "backend" },
    })
    expect(humanDetail.messages[3]).toEqual(humanMessage)
    expect(humanDetail.messages[4]).toEqual(followUp)
  })

  test("streams live SSE events", async () => {
    const controller = new AbortController()
    const events: DaemonEvent[] = []
    let markOpen: (() => void) | undefined
    const opened = new Promise<void>((resolve) => {
      markOpen = resolve
    })

    const subscription = subscribeDaemonEvents({
      signal: controller.signal,
      onOpen: () => markOpen?.(),
      onEvent: (event) => events.push(event),
    })

    const waitForEvent = async (predicate: (event: DaemonEvent) => boolean, label: string): Promise<DaemonEvent> => {
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        const found = events.find(predicate)
        if (found) return found
        await Bun.sleep(10)
      }
      throw new Error(`Timed out waiting for SSE event: ${label}`)
    }

    await opened
    const channel = await client.humanCreateChannel({ name: "sse-room" })
    const humanMessage = await client.humanSendMessage(channel.id, { text: "live hello" })

    const createdEvent = await waitForEvent(
      (event) => event.type === "channel.created" && (event.data as { channelID?: string }).channelID === channel.id,
      "channel.created",
    )
    expect(createdEvent).toEqual({ type: "channel.created", data: { channelID: channel.id } })

    const messageEvent = await waitForEvent(
      (event) =>
        event.type === "message.created" &&
        (event.data as { channelID?: string }).channelID === channel.id &&
        (event.data as { message?: { id?: string } }).message?.id === humanMessage.id,
      "message.created",
    )
    expect(messageEvent).toEqual({
      type: "message.created",
      data: { channelID: channel.id, message: humanMessage },
    })

    // Advancing an agent read cursor emits channel.read for live read receipts.
    const readChannel = await client.humanCreateChannel({ name: "sse-read", members: ["backend"] })
    await client.wait("session-backend", { channels: [readChannel.id], timeoutMs: 500 })
    const readEvent = await waitForEvent(
      (event) => event.type === "channel.read" && (event.data as { channelID?: string }).channelID === readChannel.id,
      "channel.read",
    )
    expect(readEvent).toEqual({
      type: "channel.read",
      data: { channelID: readChannel.id, lastReadSeq: 1, aliasLower: "backend" },
    })

    controller.abort()
    await subscription
  })
})
