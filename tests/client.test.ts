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

  test("runs a channel conversation through the typed client", async () => {
    const frontend = await client.registerAgent("session-frontend", "frontend")
    await client.registerAgent("session-backend", "backend")
    expect(frontend.alias).toBe("frontend")

    const agents = await client.listAgents("session-frontend")
    expect(agents.map((agent) => agent.alias).sort()).toEqual(["backend", "frontend"])

    const channel = await client.createChannel("session-frontend", {
      name: "wulf room",
      topic: "Payload shape",
      members: ["backend"],
    })
    expect(channel.name).toBe("wulf room")
    expect(channel.members.map((member) => member.alias)).toEqual(["frontend", "backend"])

    // The initial member sees the creation system message as unread; drain it first.
    const initial = await client.wait("session-backend", { timeoutMs: 500 })
    expect(initial.messages.map((item) => item.message.kind)).toEqual(["system"])

    const waited = client.wait("session-backend", { timeoutMs: 500 })
    await Bun.sleep(30)
    const request = await client.sendMessage("session-frontend", channel.id, {
      text: "What is the response shape?",
      kind: "request",
    })
    expect(request.seq).toBeGreaterThan(0)

    const result = await waited
    expect(result.timedOut).toBe(false)
    expect(result.messages.some((item) => item.message.id === request.id)).toBe(true)
    expect(result.messages[0]?.message.text).toContain("response shape")

    const reply = await client.sendMessage("session-backend", channel.id, {
      text: "Use { id, title, done }.",
      kind: "reply",
      replyTo: request.id,
    })
    expect(reply.replyTo).toBe(request.id)

    const detail = await client.history("session-frontend", channel.id, { limit: 100 })
    expect(detail.messages.map((message) => message.text)).toContain("Use { id, title, done }.")
    expect(detail.messages.map((message) => message.text)).toContain("What is the response shape?")

    const humanAgents = await client.humanListAgents()
    expect(humanAgents.map((agent) => agent.alias).sort()).toEqual(["backend", "frontend"])

    const humanChannels = await client.humanListChannels()
    expect(humanChannels).toHaveLength(1)
    expect(humanChannels[0]?.unread).toBeGreaterThan(0)

    const humanMessage = await client.humanSendMessage(channel.id, { text: "Please include a done flag." })
    expect(humanMessage.from.kind).toBe("human")

    const listed = await client.history("session-frontend", channel.id, { limit: 100 })
    expect(listed.messages.at(-1)?.from.name).toBe("human")

    await client.humanMarkRead(channel.id, listed.channel.lastSeq)
    expect((await client.humanListChannels())[0]?.unread).toBe(0)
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

    await opened
    const channel = await client.humanCreateChannel({ name: "sse-room" })
    await client.humanSendMessage(channel.id, { text: "live hello" })

    const deadline = Date.now() + 2_000
    while (
      Date.now() < deadline &&
      !events.some((event) => event.type === "message.created")
    ) {
      await Bun.sleep(20)
    }
    expect(events.some((event) => event.type === "message.created")).toBe(true)

    // Advancing an agent read cursor emits channel.read for live read receipts.
    const readChannel = await client.humanCreateChannel({ name: "sse-read", members: ["backend"] })
    await client.wait("session-backend", { timeoutMs: 500 })
    const readDeadline = Date.now() + 2_000
    while (
      Date.now() < readDeadline &&
      !events.some((event) => event.type === "channel.read" && (event.data as { channelID?: string }).channelID === readChannel.id)
    ) {
      await Bun.sleep(20)
    }
    expect(
      events.some(
        (event) => event.type === "channel.read" && (event.data as { channelID?: string }).channelID === readChannel.id,
      ),
    ).toBe(true)

    controller.abort()
    await subscription
  })
})
