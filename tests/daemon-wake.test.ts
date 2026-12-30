import { afterEach, describe, expect, test } from "bun:test"
import { cleanupDaemons, expectError, launchDaemon, sleep } from "./daemon-helpers.ts"

afterEach(async () => {
  await cleanupDaemons()
})

describe("presence heartbeat", () => {
  test("heartbeat revives an inactive registered agent and rejects unknown sessions", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.backdateAlias("Alice", 11 * 60_000)

    const before = await d.call<{ agents: Array<{ alias: string; active: boolean; lastSeen: number }> }>(
      "GET",
      "/v1/human/agents?all=1",
    )
    const stale = before.agents.find((agent) => agent.alias === "Alice")!
    expect(stale.active).toBe(false)

    const beat = await d.heartbeat("s1")
    expect(beat.alias).toBe("Alice")
    expect(beat.active).toBe(true)
    expect(beat.lastSeen).toBeGreaterThan(stale.lastSeen)

    const after = await d.call<{ agents: Array<{ alias: string; active: boolean }> }>(
      "GET",
      "/v1/human/agents",
    )
    expect(after.agents.map((agent) => agent.alias)).toContain("Alice")

    expectError(
      await d.fetchRaw("POST", "/v1/agents/heartbeat", { sessionID: "ghost" }),
      404,
      "not_registered",
    )
  })
})

describe("wake queue", () => {
  test("enqueues wakes for members except sender, claims atomically, releases and acks", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")

    const channel = await d.createChannel("s1", "Wakes", { members: ["Bob"] })
    let pending = await d.pendingWakes()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      channelID: channel.id,
      channelName: "Wakes",
      alias: "Bob",
      sessionID: "s2",
      messageID: channel.lastMessage!.id,
      message: { seq: 1, text: "Channel created by Alice" },
    })

    const wakeID = pending[0]!.id
    const first = await d.claimWake(wakeID)
    expect(first.claimed).toBe(true)
    if (!first.claimed) throw new Error("expected claim")
    expect((await d.claimWake(wakeID)).claimed).toBe(false)
    expect(await d.pendingWakes()).toEqual([])

    expect(await d.releaseWake(wakeID, first.claimToken)).toEqual({ released: true })
    expect((await d.pendingWakes()).map((wake) => wake.id)).toEqual([wakeID])

    const second = await d.claimWake(wakeID)
    expect(second.claimed).toBe(true)
    if (!second.claimed) throw new Error("expected reclaim")
    expect(await d.ackWake(wakeID, second.claimToken)).toEqual({ acked: true })
    expect(await d.pendingWakes()).toEqual([])

    // Agent messages wake the other members and skip the sender.
    const message = await d.send("s1", channel.id, "agent hello")
    pending = await d.pendingWakes()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ messageID: message.id, alias: "Bob", sessionID: "s2" })

    // Reading via wait clears pending wakes for the read messages.
    const drained = await d.wait("s2", { timeoutMs: 200 })
    expect(drained.messages.map((item) => item.message.seq)).toEqual([1, 2])
    expect(await d.pendingWakes()).toEqual([])
  })

  test("human messages wake every member, while agents already listening are skipped", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.register("s3", "Carol")

    const channel = await d.humanCreate("Human", { members: ["Alice", "Bob", "Carol"] })
    let pending = await d.pendingWakes()
    expect(pending.map((wake) => wake.alias).sort()).toEqual(["Alice", "Bob", "Carol"])
    for (const wake of pending) {
      const claim = await d.claimWake(wake.id)
      if (!claim.claimed) throw new Error("expected claim")
      await d.ackWake(wake.id, claim.claimToken)
    }

    // Drain creation messages, then park Carol in a channel wait.
    await d.wait("s1", { timeoutMs: 200 })
    await d.wait("s2", { timeoutMs: 200 })
    await d.wait("s3", { timeoutMs: 200 })
    const abort = new AbortController()
    const waiting = d.wait("s3", { channels: [channel.id], timeoutMs: 400 }, abort.signal)
    await d.waitListening("Carol", "s3")

    const sent = await d.humanSend(channel.id, "human hello")
    await sleep(20)
    pending = await d.pendingWakes()
    expect(pending.map((wake) => wake.alias).sort()).toEqual(["Alice", "Bob"])
    expect(pending.every((wake) => wake.messageID === sent.id)).toBe(true)

    const carolResult = await waiting
    expect(carolResult.messages.map((item) => item.message.id)).toEqual([sent.id])
    abort.abort()

    // Alice and Bob still have pending wakes until they read.
    expect((await d.pendingWakes()).map((wake) => wake.alias).sort()).toEqual(["Alice", "Bob"])
    await d.wait("s1", { timeoutMs: 200 })
    await d.wait("s2", { timeoutMs: 200 })
    expect(await d.pendingWakes()).toEqual([])
  })
})
