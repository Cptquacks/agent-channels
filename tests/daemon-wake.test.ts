import { afterEach, describe, expect, test } from "bun:test"
import { cleanupDaemons, expectError, launchDaemon } from "./daemon-helpers.ts"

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
    expect(typeof first.claimToken).toBe("string")
    expect(first.claimToken.length).toBeGreaterThan(0)
    expect(first.wake.id).toBe(wakeID)
    expect((await d.claimWake(wakeID)).claimed).toBe(false)
    expect(await d.pendingWakes()).toEqual([])

    // Claimed wake is hidden from pendingWakes but still stored with the winning token.
    const claimedRow = d.queryDb(
      (db) =>
        db
          .query("SELECT claimed_at AS claimedAt, claim_token AS claimToken FROM wakes WHERE id = ?")
          .get(wakeID) as { claimedAt: number | null; claimToken: string | null } | null,
    )
    expect(claimedRow).not.toBeNull()
    expect(claimedRow!.claimedAt).not.toBeNull()
    expect(claimedRow!.claimToken).toBe(first.claimToken)

    expect(await d.releaseWake(wakeID, first.claimToken)).toEqual({ released: true })
    expect((await d.pendingWakes()).map((wake) => wake.id)).toEqual([wakeID])
    const releasedRow = d.queryDb(
      (db) =>
        db
          .query("SELECT claimed_at AS claimedAt, claim_token AS claimToken FROM wakes WHERE id = ?")
          .get(wakeID) as { claimedAt: number | null; claimToken: string | null } | null,
    )
    expect(releasedRow).toEqual({ claimedAt: null, claimToken: null })

    const second = await d.claimWake(wakeID)
    expect(second.claimed).toBe(true)
    if (!second.claimed) throw new Error("expected reclaim")
    expect(second.claimToken).not.toBe(first.claimToken)
    expect(await d.ackWake(wakeID, second.claimToken)).toEqual({ acked: true })
    expect(await d.pendingWakes()).toEqual([])

    // Ack deletes the candidate row outright (pendingWakes alone cannot prove this).
    const remainingRows = d.queryDb(
      (db) => (db.query("SELECT COUNT(*) AS count FROM wakes WHERE id = ?").get(wakeID) as { count: number }).count,
    )
    expect(remainingRows).toBe(0)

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

  test("rejects wrong claim tokens and nonexistent wakes without mutating claims", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.createChannel("s1", "Negative", { members: ["Bob"] })
    const pending = await d.pendingWakes()
    expect(pending).toHaveLength(1)
    const wakeID = pending[0]!.id

    // Nonexistent wake IDs are a clean negative result and leave existing wakes untouched.
    expect(await d.claimWake(wakeID + 1000)).toEqual({ claimed: false })
    expect(await d.claimWake(999_999)).toEqual({ claimed: false })
    expect((await d.pendingWakes()).map((wake) => wake.id)).toEqual([wakeID])

    // Malformed IDs/tokens fail validation.
    expectError(await d.fetchRaw("POST", "/v1/wakes/claim", { id: 0 }), 400, "invalid_request")
    expectError(await d.fetchRaw("POST", "/v1/wakes/ack", { id: wakeID, claimToken: "" }), 400, "invalid_request")
    expectError(await d.fetchRaw("POST", "/v1/wakes/release", { id: wakeID }), 400, "invalid_request")

    const claim = await d.claimWake(wakeID)
    expect(claim.claimed).toBe(true)
    if (!claim.claimed) throw new Error("expected claim")
    const token = claim.claimToken

    // Wrong tokens and unknown IDs do not ack, release, or alter the claimed row.
    expect(await d.ackWake(wakeID, "not-the-token")).toEqual({ acked: false })
    expect(await d.releaseWake(wakeID, "not-the-token")).toEqual({ released: false })
    expect(await d.ackWake(wakeID + 1, token)).toEqual({ acked: false })
    expect(await d.releaseWake(wakeID + 1, token)).toEqual({ released: false })
    const afterWrongToken = d.queryDb(
      (db) =>
        db
          .query("SELECT claimed_at AS claimedAt, claim_token AS claimToken FROM wakes WHERE id = ?")
          .get(wakeID) as { claimedAt: number | null; claimToken: string | null } | null,
    )
    expect(afterWrongToken).not.toBeNull()
    expect(afterWrongToken!.claimedAt).not.toBeNull()
    expect(afterWrongToken!.claimToken).toBe(token)
    expect(await d.pendingWakes()).toEqual([])
    expect(await d.claimWake(wakeID)).toEqual({ claimed: false })

    // Release restores pending; after reclaim the old token is stale.
    expect(await d.releaseWake(wakeID, token)).toEqual({ released: true })
    expect((await d.pendingWakes()).map((wake) => wake.id)).toEqual([wakeID])
    const second = await d.claimWake(wakeID)
    expect(second.claimed).toBe(true)
    if (!second.claimed) throw new Error("expected reclaim")
    expect(second.claimToken).not.toBe(token)
    expect(await d.releaseWake(wakeID, token)).toEqual({ released: false })
    expect(await d.ackWake(wakeID, token)).toEqual({ acked: false })
    expect(await d.ackWake(wakeID, second.claimToken)).toEqual({ acked: true })
    const remaining = d.queryDb(
      (db) => (db.query("SELECT COUNT(*) AS count FROM wakes WHERE id = ?").get(wakeID) as { count: number }).count,
    )
    expect(remaining).toBe(0)
    expect(await d.ackWake(wakeID, second.claimToken)).toEqual({ acked: false })
    expect(await d.releaseWake(wakeID, second.claimToken)).toEqual({ released: false })
  })

  test("expired claims become pending again and are reclaimed with a fresh token", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.createChannel("s1", "Expiry", { members: ["Bob"] })
    const [wake] = await d.pendingWakes()
    expect(wake).toBeDefined()
    if (!wake) throw new Error("expected wake")

    const first = await d.claimWake(wake.id)
    expect(first.claimed).toBe(true)
    if (!first.claimed) throw new Error("expected claim")
    expect(await d.pendingWakes()).toEqual([])

    // Backdate claimed_at beyond the 60s claim timeout.
    const staleAt = Date.now() - 2 * 60_000
    const updated = d.queryDb(
      (db) => db.query("UPDATE wakes SET claimed_at = ? WHERE id = ?").run(staleAt, wake.id).changes,
    )
    expect(updated).toBe(1)

    // Expired claim is visible as pending again.
    expect((await d.pendingWakes()).map((item) => item.id)).toEqual([wake.id])

    const second = await d.claimWake(wake.id)
    expect(second.claimed).toBe(true)
    if (!second.claimed) throw new Error("expected reclaim")
    expect(second.claimToken).not.toBe(first.claimToken)
    expect(await d.pendingWakes()).toEqual([])

    // The stale token cannot release or ack the reclaimed wake.
    expect(await d.releaseWake(wake.id, first.claimToken)).toEqual({ released: false })
    expect(await d.ackWake(wake.id, first.claimToken)).toEqual({ acked: false })
    const row = d.queryDb(
      (db) =>
        db.query("SELECT claim_token AS claimToken FROM wakes WHERE id = ?").get(wake.id) as {
          claimToken: string | null
        } | null,
    )
    expect(row).toEqual({ claimToken: second.claimToken })
    expect(await d.ackWake(wake.id, second.claimToken)).toEqual({ acked: true })
    const remaining = d.queryDb(
      (db) => (db.query("SELECT COUNT(*) AS count FROM wakes WHERE id = ?").get(wake.id) as { count: number }).count,
    )
    expect(remaining).toBe(0)
  })

  test("concurrent claims across many wakes elect exactly one winner per wake", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const channel = await d.createChannel("s1", "Burst", { members: ["Bob"] })
    const total = 12
    for (let i = 0; i < total - 1; i += 1) {
      await d.send("s1", channel.id, `burst ${i}`)
    }
    const wakes = await d.pendingWakes()
    expect(wakes).toHaveLength(total)

    const claimersPerWake = 4
    const outcomes = await Promise.all(
      wakes.map(async (wake) => {
        const results = await Promise.all(
          Array.from({ length: claimersPerWake }, () => d.claimWake(wake.id)),
        )
        return { wake, results }
      }),
    )

    const tokens = new Set<string>()
    for (const { wake, results } of outcomes) {
      const winners = results.filter((result) => result.claimed)
      expect(winners).toHaveLength(1)
      const winner = winners[0]!
      if (!winner.claimed) throw new Error("expected claim")
      expect(winner.wake.id).toBe(wake.id)
      expect(tokens.has(winner.claimToken)).toBe(false)
      tokens.add(winner.claimToken)
      expect(results.filter((result) => !result.claimed)).toHaveLength(claimersPerWake - 1)
    }
    expect(tokens.size).toBe(total)
    expect(await d.pendingWakes()).toEqual([])

    // Every wake row is claimed in the DB with one of the winning tokens.
    const rows = d.queryDb(
      (db) =>
        db.query("SELECT id, claimed_at, claim_token FROM wakes ORDER BY id").all() as Array<{
          id: number
          claimed_at: number | null
          claim_token: string | null
        }>,
    )
    expect(rows).toHaveLength(total)
    for (const row of rows) {
      expect(row.claimed_at).not.toBeNull()
      expect(row.claim_token).not.toBeNull()
      expect(tokens.has(row.claim_token!)).toBe(true)
    }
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
