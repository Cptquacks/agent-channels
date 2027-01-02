import { afterEach, describe, expect, test } from "bun:test"
import { cleanupDaemons, expectError, launchDaemon } from "./daemon-helpers.ts"

afterEach(async () => {
  await cleanupDaemons()
})

const NEGATIVE_WAIT_MS = 300

function expectTimedOutAfter(
  result: { messages: unknown[]; notices: unknown[]; timedOut: boolean },
  started: number,
  timeoutMs: number,
): void {
  expect(result).toEqual({ messages: [], notices: [], timedOut: true })
  expect(Date.now() - started).toBeGreaterThanOrEqual(timeoutMs - 25)
}

describe("long-poll wait", () => {
  test("returns immediately when unread messages exist and advances the cursor", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const channel = await d.createChannel("s1", "W1", { members: ["bob"] }) // seq 1
    await d.send("s1", channel.id, "hello") // seq 2
    expect((await d.listChannels("s2"))[0]!.unread).toBe(2)

    const started = Date.now()
    const immediate = await d.wait("s2", { channels: ["W1"], timeoutMs: 400 })
    const elapsed = Date.now() - started
    expect(immediate.timedOut).toBe(false)
    expect(elapsed).toBeLessThan(200) // far below the 400ms server timeout
    expect(immediate.notices).toEqual([])
    expect(immediate.messages.map((m) => m.channel)).toEqual([
      { id: channel.id, name: "W1" },
      { id: channel.id, name: "W1" },
    ])
    expect(immediate.messages.map((m) => m.message.seq)).toEqual([1, 2])
    expect(immediate.messages.map((m) => m.message.text)).toEqual(["Channel created by Alice", "hello"])
    expect((await d.listChannels("s2"))[0]!.unread).toBe(0)

    // Cursor advanced and persisted for the fast path.
    const cursor = d.queryDb(
      (db) =>
        db
          .query("SELECT last_read_seq AS lastReadSeq FROM members WHERE channel_id = ? AND alias_lower = ?")
          .get(channel.id, "bob") as { lastReadSeq: number } | null,
    )
    expect(cursor).toEqual({ lastReadSeq: 2 })

    // History is intact after draining (cursor advanced, messages persisted).
    expect((await d.history("s2", channel.id)).messages).toHaveLength(2)

    // Nothing new -> timeout with empty result.
    const timedOut = await d.wait("s2", { timeoutMs: 60 })
    expect(timedOut).toEqual({ messages: [], notices: [], timedOut: true })
  })

  test("wakes on agent and human messages and drains unread across channels in channel+seq order", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const alpha = await d.createChannel("s1", "Alpha", { members: ["bob"] })
    const beta = await d.createChannel("s1", "Beta", { members: ["bob"] })

    // Drain the two creation system messages, returned in ascending channel id order.
    const drained = await d.wait("s2", { timeoutMs: 300 })
    expect(drained.timedOut).toBe(false)
    expect(drained.messages).toHaveLength(2)
    expect(drained.messages.map((m) => m.channel.id)).toEqual([alpha.id, beta.id].sort())
    expect(drained.messages.map((m) => m.message.seq)).toEqual([1, 1])
    expect((await d.listChannels("s2")).every((c) => c.unread === 0)).toBe(true)

    // Wake on an agent message.
    const p1 = d.wait("s2", { timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    const sent = await d.send("s1", alpha.id, "agent hi")
    const r1 = await p1
    expect(r1.timedOut).toBe(false)
    expect(r1.notices).toEqual([])
    expect(r1.messages).toHaveLength(1)
    expect(r1.messages[0]!.channel).toEqual({ id: alpha.id, name: "Alpha" })
    expect(r1.messages[0]!.message).toEqual(sent)

    // Unread messages across channels are all drained in ascending channel + seq order.
    await d.send("s1", alpha.id, "a2")
    await d.send("s1", alpha.id, "a3")
    const humanMsg = await d.humanSend(beta.id, "h1")
    const r2 = await d.wait("s2", { timeoutMs: 300 })
    expect(r2.timedOut).toBe(false)
    expect(r2.notices).toEqual([])
    // Verify per-channel ascending seq and that both issuers are represented.
    const alphaMsgs = r2.messages.filter((m) => m.channel.id === alpha.id)
    expect(alphaMsgs.map((m) => m.message.seq)).toEqual([3, 4])
    expect(alphaMsgs.map((m) => m.message.text)).toEqual(["a2", "a3"])
    const betaMsgs = r2.messages.filter((m) => m.channel.id === beta.id)
    expect(betaMsgs).toHaveLength(1)
    expect(betaMsgs[0]!.message.text).toBe("h1")
    expect(betaMsgs[0]!.message.from).toEqual({ kind: "human", name: "human" })
    expect(betaMsgs[0]!.message.id).toBe(humanMsg.id)
    const channelOrder = r2.messages.map((m) => m.channel.id)
    expect(channelOrder).toEqual([...channelOrder].sort())
    expect((await d.listChannels("s2")).every((c) => c.unread === 0)).toBe(true)

    // Waking a pending wait with a human message.
    const p2 = d.wait("s2", { timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.humanSend(beta.id, "h2")
    const r3 = await p2
    expect(r3.timedOut).toBe(false)
    expect(r3.messages).toHaveLength(1)
    expect(r3.messages[0]!.channel).toEqual({ id: beta.id, name: "Beta" })
    expect(r3.messages[0]!.message).toMatchObject({ text: "h2", from: { kind: "human", name: "human" } })
  })

  test("scoped waits only wake and drain for their channels; bad references fail", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const a = await d.createChannel("s1", "A", { members: ["bob"] })
    const b = await d.createChannel("s1", "B", { members: ["bob"] })
    await d.createChannel("s1", "C")
    await d.wait("s2", { timeoutMs: 300 }) // drain

    // Message in an unrelated channel does not wake a scoped wait.
    let started = Date.now()
    let pending = d.wait("s2", { channels: ["A"], timeoutMs: NEGATIVE_WAIT_MS })
    await d.waitListening("Bob", "s2")
    await d.send("s1", b.id, "in B")
    expect(Date.now() - started).toBeLessThan(NEGATIVE_WAIT_MS) // action happened before waiter expiry
    let result = await pending
    expectTimedOutAfter(result, started, NEGATIVE_WAIT_MS)
    expect((await d.listChannels("s2")).find((ch) => ch.id === b.id)!.unread).toBe(1)
    expect((await d.listChannels("s2")).find((ch) => ch.id === a.id)!.unread).toBe(0)

    // Message in scope wakes and drains only the scope.
    pending = d.wait("s2", { channels: ["A"], timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.send("s1", a.id, "in A")
    result = await pending
    expect(result.timedOut).toBe(false)
    expect(result.messages.map((m) => m.message.text)).toEqual(["in A"])
    expect((await d.listChannels("s2")).find((ch) => ch.id === a.id)!.unread).toBe(0)
    expect((await d.listChannels("s2")).find((ch) => ch.id === b.id)!.unread).toBe(1)

    // Duplicate refs are fine.
    const dup = await d.wait("s2", { channels: ["B", b.id], timeoutMs: 300 })
    expect(dup.timedOut).toBe(false)
    expect(dup.messages.map((m) => m.message.text)).toEqual(["in B"])

    // Empty channel list waits (no immediate result), does not drain unread messages in other channels.
    await d.send("s1", a.id, "unread in A")
    await d.send("s1", b.id, "unread in B")
    const unreadBefore = await d.listChannels("s2")
    expect(unreadBefore.find((ch) => ch.id === a.id)!.unread).toBe(1)
    expect(unreadBefore.find((ch) => ch.id === b.id)!.unread).toBe(1)

    const emptyStarted = Date.now()
    const emptyScope = await d.wait("s2", { channels: [], timeoutMs: NEGATIVE_WAIT_MS })
    expectTimedOutAfter(emptyScope, emptyStarted, NEGATIVE_WAIT_MS)
    const unreadAfter = await d.listChannels("s2")
    expect(unreadAfter.find((ch) => ch.id === a.id)!.unread).toBe(1)
    expect(unreadAfter.find((ch) => ch.id === b.id)!.unread).toBe(1)

    // Drain the two unread messages before validation requests.
    await d.wait("s2", { timeoutMs: 300 })

    // Validation.
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "s2", channels: ["Nope"], timeoutMs: 40 }), 404, "not_found")
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "s2", channels: ["C"], timeoutMs: 40 }), 404, "not_found")
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "s2", channels: "A", timeoutMs: 40 }), 400, "invalid_request")
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "s2", channels: [1], timeoutMs: 40 }), 400, "invalid_request")
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "s2", timeoutMs: "soon" }), 400, "invalid_request")
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "s2", timeoutMs: true }), 400, "invalid_request")
    expectError(await d.fetchRaw("POST", "/v1/channels/wait", { sessionID: "ghost", timeoutMs: 40 }), 404, "not_registered")
  })

  test("concurrent waits for one agent never duplicate messages", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const ch = await d.createChannel("s1", "Multi", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain

    const started = Date.now()
    const p1 = d.wait("s2", { timeoutMs: 300 })
    const p2 = d.wait("s2", { timeoutMs: 300 })
    await d.waitWaiters("Bob", 2) // deterministic: both long-polls registered before send
    expect(d.waitersCount("Bob")).toBe(2)
    await d.waitListening("Bob", "s2")
    await d.send("s1", ch.id, "only once")

    const [r1, r2] = await Promise.all([p1, p2])
    const all = [...r1.messages, ...r2.messages]
    expect(all).toHaveLength(1)
    expect(all[0]!.message.text).toBe("only once")

    const outcomes = [r1, r2]
    const withMessage = outcomes.filter((r) => r.messages.length > 0)
    const empty = outcomes.filter((r) => r.messages.length === 0)
    expect(withMessage).toHaveLength(1)
    expect(withMessage[0]!.timedOut).toBe(false)
    expect(empty).toHaveLength(1)
    expect(empty[0]).toEqual({ messages: [], notices: [], timedOut: true })
    expect(Date.now() - started).toBeGreaterThanOrEqual(300 - 25) // loser timed out after its full wait

    expect((await d.listChannels("s2"))[0]!.unread).toBe(0)
    expect(d.waitersCount("Bob")).toBe(0)
    await d.waitListening("Bob", "s2", false)
  })

  test("membership removal and leaving while waiting resolve with removed_from_channel notices", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const r1 = await d.createChannel("s1", "R1", { members: ["bob"] })
    const r2 = await d.createChannel("s1", "R2", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain

    // Human removes Bob from R1 while he waits on all channels.
    let pending = d.wait("s2", { timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.humanRemoveMember(r1.id, "Bob")
    let result = await pending
    expect(result.timedOut).toBe(false)
    expect(result.messages).toEqual([])
    expect(result.notices).toEqual([
      {
        type: "removed_from_channel",
        channel: { id: r1.id, name: "R1" },
        text: 'You were removed from channel "R1"',
      },
    ])
    expect((await d.listChannels("s2")).map((c) => c.id)).toEqual([r2.id])
    expectError(await d.fetchRaw("GET", `/v1/channels/${r1.id}/messages?sessionID=s2`), 404, "not_found")

    // Bob leaves R2 himself while waiting -> the leaver's waiter gets a notice.
    pending = d.wait("s2", { timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    const left = await d.leave("s2", r2.id)
    expect(left.left).toBe(true)
    result = await pending
    expect(result.timedOut).toBe(false)
    expect(result.messages).toEqual([])
    expect(result.notices).toEqual([
      {
        type: "removed_from_channel",
        channel: { id: r2.id, name: "R2" },
        text: 'You were removed from channel "R2"',
      },
    ])
    expect(await d.listChannels("s2")).toEqual([])

    // A waiter scoped to another channel still receives a notice for its channel.
    const r3 = await d.createChannel("s1", "R3", { members: ["bob"] })
    const r4 = await d.createChannel("s1", "R4", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain r3 + r4
    pending = d.wait("s2", { channels: ["R3"], timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.humanRemoveMember(r3.id, "Bob")
    result = await pending
    expect(result).toEqual({
      messages: [],
      notices: [
        {
          type: "removed_from_channel",
          channel: { id: r3.id, name: "R3" },
          text: 'You were removed from channel "R3"',
        },
      ],
      timedOut: false,
    })
    expect((await d.listChannels("s2")).map((c) => c.id)).toEqual([r4.id])

    // A waiter scoped to another channel is not notified when Bob is removed from a different channel.
    const r5 = await d.createChannel("s1", "R5", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain r5
    let started = Date.now()
    pending = d.wait("s2", { channels: ["R4"], timeoutMs: NEGATIVE_WAIT_MS })
    await d.waitListening("Bob", "s2")
    await d.humanRemoveMember(r5.id, "Bob")
    expect(Date.now() - started).toBeLessThan(NEGATIVE_WAIT_MS)
    result = await pending
    expectTimedOutAfter(result, started, NEGATIVE_WAIT_MS)
    expect((await d.listChannels("s2")).map((c) => c.id)).toEqual([r4.id])
    expect((await d.history("s1", r5.id)).messages.at(-1)).toMatchObject({
      kind: "system",
      text: "human removed Bob",
    })

    // Likewise when Bob leaves a different channel than the waiter scope.
    const r6 = await d.createChannel("s1", "R6", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain r6
    started = Date.now()
    pending = d.wait("s2", { channels: ["R4"], timeoutMs: NEGATIVE_WAIT_MS })
    await d.waitListening("Bob", "s2")
    const leftOther = await d.leave("s2", r6.id)
    expect(leftOther.left).toBe(true)
    expect(Date.now() - started).toBeLessThan(NEGATIVE_WAIT_MS)
    result = await pending
    expectTimedOutAfter(result, started, NEGATIVE_WAIT_MS)
    expect((await d.listChannels("s2")).map((c) => c.id)).toEqual([r4.id])
    expect((await d.history("s1", r6.id)).messages.at(-1)).toMatchObject({
      kind: "system",
      text: "Bob left the channel",
    })

    // Removing a member produces a system message for remaining members.
    const history = await d.history("s1", r3.id)
    expect(history.messages.at(-1)).toMatchObject({ kind: "system", text: "human removed Bob" })
  })

  test("channel deletion resolves scoped and all-channel waiters with channel_deleted notices", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const d1 = await d.createChannel("s1", "D1", { members: ["bob"] })
    const d2 = await d.createChannel("s1", "D2", { members: ["bob"] })
    const other = await d.createChannel("s1", "Other")
    await d.wait("s2", { timeoutMs: 400 }) // drain

    // Deleting a channel Bob does not belong to does not wake his all-channel wait.
    let started = Date.now()
    let pending = d.wait("s2", { timeoutMs: NEGATIVE_WAIT_MS })
    await d.waitListening("Bob", "s2")
    await d.humanDelete(other.id)
    expect(Date.now() - started).toBeLessThan(NEGATIVE_WAIT_MS)
    let result = await pending
    expectTimedOutAfter(result, started, NEGATIVE_WAIT_MS)
    expect((await d.humanList()).map((c) => c.id).sort()).toEqual([d1.id, d2.id].sort())

    // Deleting a channel Bob belongs to wakes the all-channel wait with a notice only.
    pending = d.wait("s2", { timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.humanDelete(d1.id)
    result = await pending
    expect(result.timedOut).toBe(false)
    expect(result.messages).toEqual([])
    expect(result.notices).toEqual([
      {
        type: "channel_deleted",
        channel: { id: d1.id, name: "D1" },
        text: 'Channel "D1" was deleted',
      },
    ])
    expect((await d.listChannels("s2")).map((c) => c.id)).toEqual([d2.id])
    expectError(await d.fetchRaw("GET", `/v1/channels/${d1.id}/messages?sessionID=s2`), 404, "not_found")
    expectError(await d.fetchRaw("GET", `/v1/channels/${d1.id}/messages?sessionID=s1`), 404, "not_found")
    expectError(await d.fetchRaw("GET", `/v1/human/channels/${d1.id}/messages`), 404, "not_found")

    // Scoped waiter on D2 receives the notice when D2 is deleted.
    pending = d.wait("s2", { channels: ["D2"], timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.humanDelete(d2.id)
    result = await pending
    expect(result.timedOut).toBe(false)
    expect(result.messages).toEqual([])
    expect(result.notices).toEqual([
      {
        type: "channel_deleted",
        channel: { id: d2.id, name: "D2" },
        text: 'Channel "D2" was deleted',
      },
    ])

    // A scoped waiter on X is not woken when a different channel Y is deleted.
    const x = await d.createChannel("s1", "X", { members: ["bob"] })
    const y = await d.createChannel("s1", "Y", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain
    started = Date.now()
    pending = d.wait("s2", { channels: ["X"], timeoutMs: NEGATIVE_WAIT_MS })
    await d.waitListening("Bob", "s2")
    await d.humanDelete(y.id)
    expect(Date.now() - started).toBeLessThan(NEGATIVE_WAIT_MS)
    result = await pending
    expectTimedOutAfter(result, started, NEGATIVE_WAIT_MS)
    expect((await d.listChannels("s2")).map((c) => c.id)).toEqual([x.id])
    expect((await d.humanList()).map((c) => c.id)).toEqual([x.id])
  })

  test("all-channel waiter woken by being added receives recent context and a member_added notice", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")

    const base = await d.createChannel("s1", "Base")
    await d.send("s1", base.id, "ctx1") // seq 2
    await d.send("s1", base.id, "ctx2") // seq 3
    await d.createChannel("s1", "Other", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 300 }) // drain Other's creation message

    // Scoped waiter on Other is not woken by being added to Base.
    const started = Date.now()
    let pending = d.wait("s2", { channels: ["Other"], timeoutMs: NEGATIVE_WAIT_MS })
    await d.waitListening("Bob", "s2")
    await d.addMember("s1", base.id, "Bob")
    expect(Date.now() - started).toBeLessThan(NEGATIVE_WAIT_MS)
    let result = await pending
    expectTimedOutAfter(result, started, NEGATIVE_WAIT_MS)
    expect((await d.listChannels("s2")).find((c) => c.id === base.id)!.unread).toBe(4)

    // Drain the unread context that accumulated in Base (cursor was 0).
    const drained = await d.wait("s2", { timeoutMs: 300 })
    expect(drained.timedOut).toBe(false)
    expect(drained.messages.filter((m) => m.channel.id === base.id).map((m) => m.message.seq)).toEqual([1, 2, 3, 4])
    expect(drained.messages.filter((m) => m.channel.id === base.id).map((m) => m.message.text)).toEqual([
      "Channel created by Alice",
      "ctx1",
      "ctx2",
      "Alice added Bob",
    ])
    expect((await d.listChannels("s2")).every((c) => c.unread === 0)).toBe(true)

    // All-channel waiter woken by an add gets context messages plus a member_added notice.
    const base2 = await d.createChannel("s1", "Base 2")
    await d.send("s1", base2.id, "b1")
    await d.send("s1", base2.id, "b2")
    pending = d.wait("s2", { timeoutMs: 300 })
    await d.waitListening("Bob", "s2")
    await d.addMember("s1", base2.id, "Bob")
    result = await pending
    expect(result.timedOut).toBe(false)
    const base2Msgs = result.messages.filter((m) => m.channel.id === base2.id)
    expect(base2Msgs.map((m) => m.message.seq)).toEqual([1, 2, 3, 4])
    expect(base2Msgs.at(-1)!.message).toMatchObject({ kind: "system", text: "Alice added Bob" })
    expect(result.notices).toEqual([
      {
        type: "member_added",
        channel: { id: base2.id, name: "Base 2" },
        text: 'You were added to channel "Base 2"',
      },
    ])
    expect((await d.listChannels("s2")).find((c) => c.id === base2.id)!.unread).toBe(0)
  })

  test("clamps timeoutMs to configured bounds, uses default, and cleans up on client abort", async () => {
    const d = await launchDaemon({ minWaitMs: 30, maxWaitMs: 120, defaultWaitMs: 80 })
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.createChannel("s1", "Timed", { members: ["bob"] })
    await d.wait("s2", { timeoutMs: 80 }) // drain

    // Below min -> clamped up to 30ms (distinguishable from 1ms and the 80ms default).
    let started = Date.now()
    let res = await d.wait("s2", { timeoutMs: 1 })
    expect(res).toEqual({ messages: [], notices: [], timedOut: true })
    let elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(20)
    expect(elapsed).toBeLessThan(65)

    // Omitted -> defaultWaitMs (80ms), distinct from min 30ms and max 120ms.
    started = Date.now()
    res = await d.wait("s2")
    expect(res).toEqual({ messages: [], notices: [], timedOut: true })
    elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(65)
    expect(elapsed).toBeLessThan(105)

    // Above max -> clamped down to 120ms (distinguishable from default 80ms and 99999ms).
    started = Date.now()
    res = await d.wait("s2", { timeoutMs: 99_999 })
    expect(res).toEqual({ messages: [], notices: [], timedOut: true })
    elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(110)
    expect(elapsed).toBeLessThan(500)

    // Client abort removes the waiter and clears presence promptly; unread messages are preserved.
    const abortDaemon = await launchDaemon({ minWaitMs: 30, maxWaitMs: 10_000, defaultWaitMs: 10_000 })
    await abortDaemon.register("s1", "Alice")
    await abortDaemon.register("s2", "Bob")
    const abortChannel = await abortDaemon.createChannel("s1", "Abortable", { members: ["bob"] })
    await abortDaemon.wait("s2", { timeoutMs: 300 }) // drain

    const ac = new AbortController()
    const pending = abortDaemon.wait("s2", { timeoutMs: 10_000 }, ac.signal)
    await abortDaemon.waitWaiters("Bob", 1)
    await abortDaemon.waitListening("Bob", "s2")
    const abortStarted = Date.now()
    ac.abort()
    let aborted = false
    try {
      await pending
    } catch {
      aborted = true
    }
    expect(aborted).toBe(true)
    await abortDaemon.waitWaiters("Bob", 0, 1_000)
    await abortDaemon.waitListening("Bob", "s2", false, 1_000)
    expect(Date.now() - abortStarted).toBeLessThan(2_000) // far below the 10s server timeout
    expect(abortDaemon.waitersCount("Bob")).toBe(0)

    await abortDaemon.send("s1", abortChannel.id, "after abort")
    expect((await abortDaemon.listChannels("s2"))[0]!.unread).toBe(1)
    const drained = await abortDaemon.wait("s2", { timeoutMs: 80 })
    expect(drained.timedOut).toBe(false)
    expect(drained.messages.map((m) => m.message.text)).toEqual(["after abort"])
    expect((await abortDaemon.listChannels("s2"))[0]!.unread).toBe(0)
  })
})
