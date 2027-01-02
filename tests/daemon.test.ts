import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startDaemon } from "../src/daemon/main.ts"
import type { Message } from "../src/shared/types.ts"
import { cleanupDaemons, expectError, launchDaemon, sleep } from "./daemon-helpers.ts"

afterEach(async () => {
  await cleanupDaemons()
})

function seqs(messages: Message[]): number[] {
  return messages.map((m) => m.seq)
}

const PACKAGE_VERSION = (
  JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }
).version

describe("health, auth and request validation", () => {
  test("health is public; all other routes require the bearer token", async () => {
    const d = await launchDaemon()
    const health = await d.fetchRaw("GET", "/v1/health", undefined, { token: null })
    expect(health.status).toBe(200)
    expect(health.data.ok).toBe(true)
    expect(health.data.version).toBe(PACKAGE_VERSION)
    expect(health.data.pid).toBe(process.pid)
    expect(typeof health.data.startedAt).toBe("number")

    // Health does not require or check the token.
    const withBadToken = await d.fetchRaw("GET", "/v1/health", undefined, { token: "nope" })
    expect(withBadToken.status).toBe(200)

    expectError(await d.fetchRaw("GET", "/v1/human/channels", undefined, { token: null }), 401, "unauthorized")
    expectError(await d.fetchRaw("GET", "/v1/human/channels", undefined, { token: "wrong" }), 401, "unauthorized")
    expectError(await d.fetchRaw("POST", "/v1/agents/register", { sessionID: "s1", alias: "a" }, { token: null }), 401, "unauthorized")
    expectError(await d.fetchRaw("GET", "/v1/events", undefined, { token: null }), 401, "unauthorized")

    // Invalid JSON and non-object JSON.
    expectError(
      await d.fetchRaw("POST", "/v1/agents/register", undefined, { rawBody: "{not-json" }),
      400,
      "invalid_json",
    )
    expectError(
      await d.fetchRaw("POST", "/v1/agents/register", undefined, { rawBody: "[1,2,3]" }),
      400,
      "invalid_request",
    )
    // Missing body -> invalid JSON.
    expectError(await d.fetchRaw("POST", "/v1/agents/register", undefined), 400, "invalid_json")

    // Body size limit.
    const huge = JSON.stringify({ sessionID: "s1", alias: "a", text: "x".repeat(1024 * 1024 + 64) })
    expectError(await d.fetchRaw("POST", "/v1/agents/register", undefined, { rawBody: huge }), 413, "payload_too_large")

    // Unknown route.
    expectError(await d.fetchRaw("GET", "/v1/nope"), 404, "not_found")
  })
})

describe("daemon lifecycle", () => {
  test("writes daemon.json atomically with mode 0600, uses WAL, removes state on stop", async () => {
    const d = await launchDaemon()
    const daemonPath = join(d.home, "daemon.json")
    expect(existsSync(daemonPath)).toBe(true)
    expect(statSync(daemonPath).mode & 0o777).toBe(0o600)
    const info = JSON.parse(readFileSync(daemonPath, "utf8"))
    expect(info).toEqual(d.info)
    expect(info.url).toBe(`http://127.0.0.1:${info.port}`)
    expect(info.token).toMatch(/^[0-9a-f]{64}$/)
    expect(info.version).toBe(PACKAGE_VERSION)
    expect(info.pid).toBe(process.pid)
    expect(existsSync(join(d.home, "channels.db"))).toBe(true)

    const journal = d.queryDb((db) => (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode)
    expect(journal.toLowerCase()).toBe("wal")

    // Stopping removes daemon.json (it belongs to this daemon).
    await d.handle.stop()
    expect(existsSync(daemonPath)).toBe(false)
    // Second stop is a no-op.
    await d.handle.stop()
  })

  test("does not overwrite daemon.json when a healthy daemon already runs; concurrent starts adopt it", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-channels-lock-"))
    const opts = { home, minWaitMs: 10, maxWaitMs: 400, defaultWaitMs: 300, idleHeartbeatMs: 60 }
    const a = await startDaemon(opts)
    const b = await startDaemon(opts)
    try {
      expect(a.owned).toBe(true)
      expect(b.owned).toBe(false)
      expect(b.info).toEqual(a.info)
      const raw = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"))
      expect(raw.token).toBe(a.info.token)

      // Stopping an adopted handle must not remove the owner's daemon.json.
      await b.stop()
      expect(existsSync(join(home, "daemon.json"))).toBe(true)

      // A concurrent pair of fresh starters results in exactly one owner.
      const home2 = mkdtempSync(join(tmpdir(), "agent-channels-lock2-"))
      const opts2 = { ...opts, home: home2 }
      const [c, e] = await Promise.all([startDaemon(opts2), startDaemon(opts2)])
      try {
        expect([c.owned, e.owned].filter(Boolean).length).toBe(1)
        expect(c.info.url).toBe(e.info.url)
        expect(c.info.token).toBe(e.info.token)
        const raw2 = JSON.parse(readFileSync(join(home2, "daemon.json"), "utf8"))
        expect(raw2.token).toBe(c.info.token)
      } finally {
        await Promise.all([c.stop(), e.stop()])
        rmSync(home2, { recursive: true, force: true })
      }
    } finally {
      await a.stop()
      await b.stop()
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("agent registration and aliases", () => {
  test("registers, validates aliases, rejects reserved/duplicate aliases and rebinding sessions", async () => {
    const d = await launchDaemon()
    const alice = await d.register("s1", "  Alice  ")
    expect(alice.alias).toBe("Alice")
    expect(alice.active).toBe(true)
    expect(alice.listening).toBe(false)
    expect(typeof alice.createdAt).toBe("number")
    expect(typeof alice.lastSeen).toBe("number")

    // Same session + same alias updates lastSeen and returns the same agent.
    await sleep(5)
    const again = await d.register("s1", "alice")
    expect(again.alias).toBe("Alice")
    expect(again.createdAt).toBe(alice.createdAt)
    expect(again.lastSeen).toBeGreaterThan(alice.lastSeen)
    expect(again).not.toHaveProperty("sessionID")

    // Same session + different alias.
    expectError(
      await d.fetchRaw("POST", "/v1/agents/register", { sessionID: "s1", alias: "Alicia" }),
      409,
      "session_already_registered",
    )

    // Case-insensitive alias collision with another session.
    expectError(
      await d.fetchRaw("POST", "/v1/agents/register", { sessionID: "s2", alias: "ALICE" }),
      409,
      "alias_taken",
    )

    // Reserved and invalid aliases.
    for (const bad of ["human", "Human", " system ", "HUMAN", "", "   ", "a".repeat(33), "bad\u0001name", "bad\nname", 123, null]) {
      const res = await d.fetchRaw("POST", "/v1/agents/register", { sessionID: "s3", alias: bad })
      expect(res.status).toBe(400)
      expect(res.data.error.code).toBe("invalid_alias")
    }

    // 32 chars is allowed, including inner spaces.
    const maxAlias = "a".repeat(32)
    const longAgent = await d.register("s4", maxAlias)
    expect(longAgent.alias).toBe(maxAlias)

    // Missing sessionID.
    expectError(await d.fetchRaw("POST", "/v1/agents/register", { alias: "Nope" }), 400, "invalid_request")

    // Unregistered sessions get 404 not_registered mentioning agent_register.
    const unregistered = await d.fetchRaw("GET", "/v1/channels?sessionID=ghost-session")
    expectError(unregistered, 404, "not_registered")
    expect(unregistered.data.error.message).toContain("agent_register")

    const unregisteredWrite = await d.fetchRaw("POST", "/v1/channels", { sessionID: "ghost-session", name: "X" })
    expectError(unregisteredWrite, 404, "not_registered")
  })

  test("inactive aliases can be reclaimed and keep channel memberships; listening counts as active", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const created = await d.humanCreate("Shared", { members: ["Alice"] })
    expect(created.members.map((m) => m.alias)).toEqual(["Alice"])

    // While active, the alias is taken.
    expectError(
      await d.fetchRaw("POST", "/v1/agents/register", { sessionID: "s3", alias: "alice" }),
      409,
      "alias_taken",
    )

    // Backdate Alice so the alias is inactive.
    await d.backdateAlias("Alice", 11 * 60_000)
    const reclaimed = await d.register("s3", "alice")
    expect(reclaimed.alias).toBe("alice")
    expect(reclaimed.active).toBe(true)

    // Old session is no longer registered.
    expectError(await d.fetchRaw("GET", "/v1/channels?sessionID=s1"), 404, "not_registered")

    // Memberships remain attached to the alias.
    const channels = await d.listChannels("s3")
    expect(channels.map((c) => c.id)).toEqual([created.id])
    expect(channels[0]!.members.map((m) => m.alias)).toEqual(["alice"])
    expect(channels[0]!.unread).toBe(1)
    const detail = await d.history("s3", created.id)
    expect(detail.messages).toHaveLength(1)
    expect(detail.channel.members[0]!.alias).toBe("alice")

    // Listening keeps a stale alias active: while Bob is waiting he cannot be reclaimed.
    await d.register("s4", "Charlie")
    const channel = await d.humanCreate("Waiting Room", { members: ["Bob", "Charlie"] })
    await d.wait("s2") // drain unread
    await d.wait("s4")
    const ac = new AbortController()
    const waiting = d.wait("s2", {}, ac.signal).catch(() => undefined)
    await d.waitListening("Bob", "s2")
    await d.backdateAlias("Bob", 20 * 60_000)
    expectError(
      await d.fetchRaw("POST", "/v1/agents/register", { sessionID: "s5", alias: "bob" }),
      409,
      "alias_taken",
    )
    ac.abort()
    await waiting
    // Poll with Charlie's session so Bob's lastSeen stays backdated.
    await d.waitListening("Bob", "s2", false, 2000, "s4")
    // Now Bob is inactive and can be reclaimed.
    const bob2 = await d.register("s5", "bob")
    expect(bob2.alias).toBe("bob")
    expect((await d.listChannels("s5")).map((c) => c.id)).toEqual([channel.id])
  })
})

describe("channel creation and initial members", () => {
  test("creates channels with slugs, system message, cursors and initial members", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")

    const channel = await d.createChannel("s1", "Project Alpha", { topic: "  Kickoff  ", members: ["bob"] })
    expect(channel.id).toMatch(/^project-alpha-[0-9a-f]{4}$/)
    expect(channel.name).toBe("Project Alpha")
    expect(channel.topic).toBe("Kickoff")
    expect(channel.createdBy).toBe("Alice")
    expect(channel.lastSeq).toBe(1)
    expect(channel.unread).toBe(0)
    expect(channel.members.map((m) => m.alias)).toEqual(["Alice", "Bob"])
    expect(channel.members.map((m) => m.lastReadSeq)).toEqual([1, 0])
    expect(channel.members.every((m) => m.active && !m.listening)).toBe(true)
    expect(channel.lastMessage).toMatchObject({
      seq: 1,
      kind: "system",
      text: "Channel created by Alice",
      from: { kind: "system", name: "system" },
      channelID: channel.id,
    })

    // Initial member sees the creation message as unread.
    const bobChannels = await d.listChannels("s2")
    expect(bobChannels).toHaveLength(1)
    expect(bobChannels[0]!.unread).toBe(1)
    const bobHistory = await d.history("s2", channel.id)
    expect(bobHistory.messages.map((m) => m.text)).toEqual(["Channel created by Alice"])
    expect(bobHistory.hasMore).toBe(false)
    expect(bobHistory.channel.unread).toBe(1)

    // Unicode-only names fall back to the "channel" slug.
    const unicode = await d.createChannel("s1", "日本語")
    expect(unicode.id).toMatch(/^channel-[0-9a-f]{4}$/)
    expect(unicode.name).toBe("日本語")

    // Deduplicates member lists and ignores the creator alias.
    const deduped = await d.createChannel("s1", "Dedupe", { members: ["Bob", "bob", "alice", "BOB"] })
    expect(deduped.members.map((m) => m.alias)).toEqual(["Alice", "Bob"])

    // Boundary lengths are accepted while one past the limit is rejected.
    const boundary = await d.createChannel("s1", "n".repeat(80), { topic: "t".repeat(280) })
    expect(boundary.name).toHaveLength(80)
    expect(boundary.topic).toHaveLength(280)

    // Validation.
    expectError(await d.fetchRaw("POST", "/v1/channels", { sessionID: "s1", name: "   " }), 400, "invalid_channel_name")
    expectError(await d.fetchRaw("POST", "/v1/channels", { sessionID: "s1", name: "x".repeat(81) }), 400, "invalid_channel_name")
    expectError(await d.fetchRaw("POST", "/v1/channels", { sessionID: "s1", name: "T", topic: "t".repeat(281) }), 400, "invalid_topic")
    expectError(await d.fetchRaw("POST", "/v1/channels", { sessionID: "s1", name: "T", topic: 42 }), 400, "invalid_topic")
    expectError(
      await d.fetchRaw("POST", "/v1/channels", { sessionID: "s1", name: "T", members: ["Ghost"] }),
      404,
      "agent_not_found",
    )
    expectError(
      await d.fetchRaw("POST", "/v1/channels", { sessionID: "s1", name: "T", members: ["human"] }),
      400,
      "invalid_alias",
    )

    // Human-created channel.
    const humanChannel = await d.humanCreate("Ops Room", { topic: "ops", members: ["Bob"] })
    expect(humanChannel.createdBy).toBe("human")
    expect(humanChannel.members.map((m) => m.alias)).toEqual(["Bob"])
    expect(humanChannel.members[0]!.lastReadSeq).toBe(0)
    expect(humanChannel.unread).toBe(0)
    expect(humanChannel.lastSeq).toBe(1)
    expect(humanChannel.lastMessage).toMatchObject({
      seq: 1,
      kind: "system",
      text: "Channel created by human",
      from: { kind: "system", name: "system" },
    })
    expect((await d.humanList()).find((c) => c.id === humanChannel.id)!.unread).toBe(0)
    expect((await d.listChannels("s2")).find((c) => c.id === humanChannel.id)!.unread).toBe(1)

    // Human creation validation for members.
    expectError(
      await d.fetchRaw("POST", "/v1/human/channels", { name: "NoGhost", members: ["Ghost"] }),
      404,
      "agent_not_found",
    )
    await d.register("s3", "Charlie")
    await d.backdateAlias("Charlie", 11 * 60_000)
    const before = (await d.humanList()).length
    const withInactive = await d.humanCreate("WithCharlie", { members: ["Charlie"] })
    expect(withInactive.members.map((m) => m.alias)).toEqual(["Charlie"])
    expect((await d.humanList()).length).toBe(before + 1)

    // Duplicate names yield distinct IDs.
    const one = await d.createChannel("s1", "Same Name")
    const two = await d.createChannel("s1", "Same Name")
    expect(one.id).not.toBe(two.id)
    expect(one.name).toBe(two.name)
  })
})

describe("channel reference resolution and access control", () => {
  test("resolves by id, case-insensitive name and slug; reports ambiguity; hides inaccessible channels", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.register("s3", "Charlie")

    const a1 = await d.createChannel("s1", "Team Chat")
    const a2 = await d.createChannel("s1", "Team Chat")
    expect(a1.id).not.toBe(a2.id)

    // Exact ID always resolves.
    expect((await d.history("s1", a1.id)).channel.id).toBe(a1.id)
    expect((await d.history("s1", a2.id)).channel.id).toBe(a2.id)

    // Name and slug are ambiguous between the two channels.
    for (const ref of ["Team Chat", "team chat", "TEAM CHAT", "team-chat"]) {
      const res = await d.fetchRaw("GET", `/v1/channels/${encodeURIComponent(ref)}/messages?sessionID=s1`)
      expectError(res, 409, "channel_ambiguous")
      expect(res.data.error.message).toContain(a1.id)
      expect(res.data.error.message).toContain(a2.id)
      expect(res.data.error.details.candidates.sort()).toEqual([a1.id, a2.id].sort())
    }
    // Human sees all channels, so the reference is ambiguous for them too.
    expectError(
      await d.fetchRaw("GET", `/v1/human/channels/${encodeURIComponent("Team Chat")}/messages`),
      409,
      "channel_ambiguous",
    )
    expect((await d.humanHistory(a1.id)).channel.id).toBe(a1.id)

    // Unique name/slug resolves.
    const design = await d.createChannel("s1", "Design Review")
    expect(design.id).toMatch(/^design-review-[0-9a-f]{4}$/)
    for (const ref of ["Design Review", "design review", "design-review", "DESIGN-REVIEW"]) {
      expect((await d.history("s1", ref)).channel.id).toBe(design.id)
    }
    // Sending works through a friendly reference too.
    const sent = await d.call<Message>("POST", `/v1/channels/${encodeURIComponent("Design Review")}/messages`, {
      sessionID: "s1",
      text: "via name",
    })
    expect(sent.channelID).toBe(design.id)
    expect(sent.seq).toBe(2)

    // Non-members cannot see or touch the channel at all.
    expect(await d.listChannels("s2")).toEqual([])
    expectError(await d.fetchRaw("GET", `/v1/channels/${a1.id}/messages?sessionID=s2`), 404, "not_found")
    expectError(
      await d.fetchRaw("GET", `/v1/channels/${encodeURIComponent("Team Chat")}/messages?sessionID=s2`),
      404,
      "not_found",
    )
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${a1.id}/messages`, { sessionID: "s2", text: "intruder" }),
      404,
      "not_found",
    )
    expectError(await d.fetchRaw("POST", `/v1/channels/${a1.id}/leave`, { sessionID: "s2" }), 404, "not_found")
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${a1.id}/members`, { sessionID: "s2", alias: "Alice" }),
      404,
      "not_found",
    )

    // A friendly reference is resolved only among channels the principal can access.
    await d.addMember("s1", a1.id, "Charlie")
    const charlieView = await d.history("s3", "Team Chat")
    expect(charlieView.channel.id).toBe(a1.id)
    expectError(await d.fetchRaw("GET", `/v1/channels/${a2.id}/messages?sessionID=s3`), 404, "not_found")
    // Creating a member in another channel they don't belong to is also hidden.
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${a2.id}/members`, { sessionID: "s3", alias: "Bob" }),
      404,
      "not_found",
    )
  })
})

describe("membership management", () => {
  test("adding a member sets the recent-context cursor before the system message; leave works", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.register("s3", "Charlie")

    const room = await d.createChannel("s1", "Room")
    for (let i = 1; i <= 5; i++) await d.send("s1", room.id, `m${i}`)
    // seq 1 is creation; seq 2..6 are messages.
    const added = await d.addMember("s1", "Room", "Bob")
    expect(added.added).toBe("Bob")
    const bobMember = added.channel.members.find((m) => m.alias === "Bob")!
    expect(bobMember.lastReadSeq).toBe(0) // max(0, 6 - 20)
    // The "Alice added Bob" system message itself is unread for Alice too.
    expect(added.channel.unread).toBe(1)

    const bobHistory = await d.history("s2", room.id)
    expect(seqs(bobHistory.messages)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(bobHistory.messages[6]).toMatchObject({
      kind: "system",
      text: "Alice added Bob",
      from: { kind: "system", name: "system" },
    })
    expect((await d.listChannels("s2")).find((c) => c.id === room.id)!.unread).toBe(7)

    // Errors when adding.
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${room.id}/members`, { sessionID: "s1", alias: "bob" }),
      409,
      "already_member",
    )
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${room.id}/members`, { sessionID: "s1", alias: "Ghost" }),
      404,
      "agent_not_found",
    )
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${room.id}/members`, { sessionID: "s1", alias: "system" }),
      400,
      "invalid_alias",
    )
    // Registered inactive agents can still be added by alias.
    await d.register("s4", "Dana")
    await d.backdateAlias("Dana", 11 * 60_000)
    const addedInactive = await d.addMember("s1", room.id, "Dana")
    expect(addedInactive.added).toBe("Dana")
    expect(addedInactive.channel.members.map((m) => m.alias)).toEqual(["Alice", "Bob", "Dana"])
    expect(addedInactive.channel.members.find((m) => m.alias === "Dana")).toMatchObject({
      alias: "Dana",
      active: false,
      listening: false,
      lastReadSeq: 0,
    })
    // Re-registering the same session after the alias TTL reactivates Charlie.
    await d.backdateAlias("Charlie", 11 * 60_000)
    const charlieInactive = (await d.listAgents("s1", true)).find((a) => a.alias === "Charlie")!
    expect(charlieInactive.active).toBe(false)
    const reactivated = await d.register("s3", "Charlie")
    expect(reactivated.active).toBe(true)
    expect(reactivated.lastSeen).toBeGreaterThan(charlieInactive.lastSeen)
    const addedByBob = await d.addMember("s2", room.id, "Charlie")
    expect(addedByBob.added).toBe("Charlie")
    expect(addedByBob.channel.members.find((m) => m.alias === "Charlie")).toMatchObject({
      alias: "Charlie",
      active: true,
      listening: false,
      lastReadSeq: 0,
    })
    const charlieHistory = await d.history("s3", room.id)
    expect(charlieHistory.messages.at(-1)).toMatchObject({ text: "Bob added Charlie", kind: "system", seq: 9 })

    // >20 messages: join cursor is max(0, maxSeq - 20).
    const deep = await d.createChannel("s1", "Deep")
    for (let i = 1; i <= 25; i++) await d.send("s1", deep.id, `d${i}`)
    // seq 1 creation + 25 messages => lastSeq 26.
    const deepAdded = await d.addMember("s1", deep.id, "Bob")
    const deepBob = deepAdded.channel.members.find((m) => m.alias === "Bob")!
    expect(deepBob.lastReadSeq).toBe(6) // 26 - 20
    const deepHistory = await d.history("s2", deep.id, { afterSeq: 6 })
    expect(seqs(deepHistory.messages)).toHaveLength(21)
    expect(seqs(deepHistory.messages)[0]).toBe(7)
    expect(seqs(deepHistory.messages).at(-1)).toBe(27)
    expect(deepHistory.messages.at(-1)).toMatchObject({ text: "Alice added Bob", kind: "system" })
    expect((await d.listChannels("s2")).find((c) => c.id === deep.id)!.unread).toBe(21)

    // Sending advances the sender's own cursor.
    const bobMsg = await d.send("s2", deep.id, "bob here")
    expect(bobMsg.seq).toBe(28)
    expect((await d.listChannels("s2")).find((c) => c.id === deep.id)!.unread).toBe(0)

    // Agent leaves channel.
    const left = await d.leave("s1", "Room")
    expect(left).toEqual({ channelID: room.id, name: "Room", left: true })
    expect((await d.listChannels("s1")).some((c) => c.id === room.id)).toBe(false)
    expectError(await d.fetchRaw("GET", `/v1/channels/${room.id}/messages?sessionID=s1`), 404, "not_found")
    const afterLeave = await d.history("s2", room.id)
    expect(afterLeave.messages.at(-1)).toMatchObject({ text: "Alice left the channel", kind: "system" })
    expectError(await d.fetchRaw("POST", `/v1/channels/${room.id}/leave`, { sessionID: "s1" }), 404, "not_found")

    // Leaving keeps the alias registered and other channels intact.
    expect((await d.listChannels("s1")).map((c) => c.id)).toContain(deep.id)
  })
})

describe("messages and history", () => {
  test("validates message input and handles replyTo", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const other = await d.createChannel("s1", "Other")
    const otherMsg = await d.send("s1", other.id, "elsewhere")
    const ch = await d.createChannel("s1", "Validation")

    // Non-member cannot send.
    expectError(
      await d.fetchRaw("POST", `/v1/channels/${ch.id}/messages`, { sessionID: "s2", text: "hi" }),
      404,
      "not_found",
    )

    const badBodies: Array<{ body: Record<string, unknown>; code: string }> = [
      { body: { sessionID: "s1", text: "" }, code: "invalid_message" },
      { body: { sessionID: "s1", text: "   \n\t " }, code: "invalid_message" },
      { body: { sessionID: "s1", text: 123 }, code: "invalid_message" },
      { body: { sessionID: "s1", text: "x".repeat(16001) }, code: "invalid_message" },
      { body: { text: "hi" }, code: "invalid_request" },
      { body: { sessionID: "s1", text: "hi", kind: "system" }, code: "invalid_kind" },
      { body: { sessionID: "s1", text: "hi", kind: "bogus" }, code: "invalid_kind" },
      { body: { sessionID: "s1", text: "hi", kind: 7 }, code: "invalid_kind" },
      { body: { sessionID: "s1", text: "hi", replyTo: "missing-id" }, code: "invalid_reply_to" },
      { body: { sessionID: "s1", text: "hi", replyTo: "" }, code: "invalid_reply_to" },
      { body: { sessionID: "s1", text: "hi", replyTo: 123 }, code: "invalid_reply_to" },
      { body: { sessionID: "s1", text: "hi", replyTo: otherMsg.id }, code: "invalid_reply_to" },
    ]
    for (const { body, code } of badBodies) {
      expectError(await d.fetchRaw("POST", `/v1/channels/${ch.id}/messages`, body), 400, code)
    }

    const trimmed = await d.send("s1", ch.id, "  hello  ")
    expect(trimmed.text).toBe("hello")
    expect(trimmed.seq).toBe(2)
    expect(trimmed.from).toEqual({ kind: "agent", alias: "Alice", name: "Alice" })
    expect(trimmed.kind).toBe("message")
    expect(trimmed).not.toHaveProperty("replyTo")

    const request = await d.send("s1", ch.id, "please review", { kind: "request" })
    expect(request.kind).toBe("request")
    const reply = await d.send("s1", ch.id, "done", { kind: "reply", replyTo: request.id })
    expect(reply.kind).toBe("reply")
    expect(reply.replyTo).toBe(request.id)
    expect(reply.seq).toBe(4)

    const long = await d.send("s1", ch.id, "y".repeat(16000))
    expect(long.text).toHaveLength(16000)
    expect(long.seq).toBe(5)

    // Unknown kind on human send is also rejected; valid human send defaults to message.
    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/${ch.id}/messages`, { text: "x", kind: "system" }),
      400,
      "invalid_kind",
    )
    expectError(await d.fetchRaw("POST", `/v1/human/channels/${ch.id}/messages`, { text: "  " }), 400, "invalid_message")
  })

  test("history pagination, afterSeq, beforeSeq, limits, unread counts and lastMessage", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    const ch = await d.createChannel("s1", "Paging") // seq 1 created
    await d.addMember("s1", ch.id, "Bob") // seq 2 "Alice added Bob"
    for (let i = 1; i <= 10; i++) await d.send("s1", ch.id, `m${i}`) // seq 3..12

    // Default history: all messages ascending, limit 50.
    const all = await d.history("s2", ch.id)
    expect(seqs(all.messages)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(all.hasMore).toBe(false)
    expect(all.channel.unread).toBe(12)
    expect(all.channel.lastSeq).toBe(12)
    expect(all.channel.lastMessage).toMatchObject({ seq: 12, text: "m10", channelID: ch.id })
    // Reading history does not advance the cursor.
    expect((await d.listChannels("s2"))[0]!.unread).toBe(12)

    // Newest `limit` messages, ascending, with hasMore for older ones.
    const last3 = await d.history("s2", ch.id, { limit: 3 })
    expect(seqs(last3.messages)).toEqual([10, 11, 12])
    expect(last3.hasMore).toBe(true)

    // beforeSeq pages older messages (exclusive).
    const older3 = await d.history("s2", ch.id, { beforeSeq: 10, limit: 3 })
    expect(seqs(older3.messages)).toEqual([7, 8, 9])
    expect(older3.hasMore).toBe(true)
    const oldest = await d.history("s2", ch.id, { beforeSeq: 3, limit: 2 })
    expect(seqs(oldest.messages)).toEqual([1, 2])
    expect(oldest.hasMore).toBe(false)
    const beforeStart = await d.history("s2", ch.id, { beforeSeq: 1 })
    expect(beforeStart.messages).toEqual([])
    expect(beforeStart.hasMore).toBe(false)

    // afterSeq is exclusive and still returns the newest `limit` matching messages.
    const afterLimited = await d.history("s2", ch.id, { afterSeq: 2, limit: 4 })
    expect(seqs(afterLimited.messages)).toEqual([9, 10, 11, 12])
    expect(afterLimited.hasMore).toBe(true)
    const afterAll = await d.history("s2", ch.id, { afterSeq: 2, limit: 100 })
    expect(seqs(afterAll.messages)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(afterAll.hasMore).toBe(false)
    const afterEnd = await d.history("s2", ch.id, { afterSeq: 12 })
    expect(afterEnd.messages).toEqual([])
    expect(afterEnd.hasMore).toBe(false)
    const afterBefore = await d.history("s2", ch.id, { afterSeq: 2, beforeSeq: 5 })
    expect(seqs(afterBefore.messages)).toEqual([3, 4])

    // Limit clamping.
    const clampedLow = await d.history("s2", ch.id, { limit: 0 })
    expect(seqs(clampedLow.messages)).toEqual([12])
    expect(clampedLow.hasMore).toBe(true)
    const clampedHigh = await d.history("s2", ch.id, { limit: 500 })
    expect(seqs(clampedHigh.messages)).toHaveLength(12)
    expect(clampedHigh.hasMore).toBe(false)

    // Invalid query parameters.
    expectError(await d.fetchRaw("GET", `/v1/channels/${ch.id}/messages?sessionID=s2&limit=abc`), 400, "invalid_request")
    expectError(await d.fetchRaw("GET", `/v1/channels/${ch.id}/messages?sessionID=s2&beforeSeq=abc`), 400, "invalid_request")
    expectError(await d.fetchRaw("GET", `/v1/channels/${ch.id}/messages?sessionID=s2&afterSeq=abc`), 400, "invalid_request")

    // Bob sends: his cursor advances to the new seq; Alice gets 1 unread.
    const bobMsg = await d.send("s2", ch.id, "bob msg")
    expect(bobMsg.seq).toBe(13)
    const bobSummary = (await d.listChannels("s2"))[0]!
    expect(bobSummary.unread).toBe(0)
    expect(bobSummary.lastSeq).toBe(13)
    expect(bobSummary.lastMessage).toMatchObject({ seq: 13, text: "bob msg", from: { kind: "agent", alias: "Bob", name: "Bob" } })
    const aliceSummary = (await d.listChannels("s1"))[0]!
    expect(aliceSummary.unread).toBe(1)
    // Human has default cursor 0 and sees everything unread.
    expect((await d.humanList())[0]!.unread).toBe(13)
  })

  test("enforces the default 50 and maximum 200 history limits", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    const ch = await d.createChannel("s1", "Big History")
    const total = 201 // seq 1 creation + 200 messages
    for (let i = 1; i <= total - 1; i++) await d.send("s1", ch.id, `m${i}`)
    expect((await d.history("s1", ch.id, { limit: 1 })).channel.lastSeq).toBe(total)

    const defaultPage = await d.history("s1", ch.id)
    expect(defaultPage.messages).toHaveLength(50)
    expect(defaultPage.hasMore).toBe(true)
    expect(seqs(defaultPage.messages)).toEqual(Array.from({ length: 50 }, (_, i) => total - 49 + i))
    expect(defaultPage.messages.at(-1)!.seq).toBe(total)

    const explicitDefault = await d.history("s1", ch.id, { limit: 50 })
    expect(seqs(explicitDefault.messages)).toEqual(seqs(defaultPage.messages))
    expect(explicitDefault.hasMore).toBe(true)

    const maxPage = await d.history("s1", ch.id, { limit: 500 })
    expect(maxPage.messages).toHaveLength(200)
    expect(maxPage.hasMore).toBe(true)
    expect(seqs(maxPage.messages)).toEqual(Array.from({ length: 200 }, (_, i) => total - 199 + i))
    expect(maxPage.messages[0]!.seq).toBe(2)
    expect(maxPage.messages.at(-1)!.seq).toBe(total)
    expect((await d.history("s1", ch.id, { limit: 200 })).messages).toHaveLength(200)
  })

  test("channel listings are sorted by most recent activity", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    const older = await d.createChannel("s1", "Older")
    await sleep(5)
    const newer = await d.createChannel("s1", "Newer")
    await sleep(5)
    expect((await d.listChannels("s1")).map((c) => c.id)).toEqual([newer.id, older.id])
    expect((await d.humanList()).map((c) => c.id)).toEqual([newer.id, older.id])

    await sleep(5)
    await d.send("s1", older.id, "activity in older")
    expect((await d.listChannels("s1")).map((c) => c.id)).toEqual([older.id, newer.id])
    expect((await d.humanList()).map((c) => c.id)).toEqual([older.id, newer.id])

    await sleep(5)
    await d.humanSend(newer.id, "activity in newer")
    expect((await d.listChannels("s1")).map((c) => c.id)).toEqual([newer.id, older.id])
    expect((await d.humanList()).map((c) => c.id)).toEqual([newer.id, older.id])
  })
})

describe("agent listing", () => {
  test("returns active agents by default, all with all=1, and updates lastSeen", async () => {
    const d = await launchDaemon()
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")
    await d.backdateAlias("Bob", 11 * 60_000)

    const active = await d.listAgents("s1")
    expect(active.map((a) => a.alias)).toEqual(["Alice"])
    expect(active[0]).toMatchObject({ alias: "Alice", active: true, listening: false })

    const all = await d.listAgents("s1", true)
    expect(all.map((a) => a.alias)).toEqual(["Alice", "Bob"])
    const bob = all.find((a) => a.alias === "Bob")!
    expect(bob.active).toBe(false)
    expect(bob.listening).toBe(false)
    for (const agent of all) expect(agent).not.toHaveProperty("sessionID")

    // Read lastSeen directly so the assertion measures listChannels, not listAgents touching Alice itself.
    const lastSeenOf = (aliasLower: string) =>
      d.queryDb(
        (db) =>
          (db.query("SELECT last_seen FROM agents WHERE alias_lower = ?").get(aliasLower) as { last_seen: number })
            .last_seen,
      )
    await sleep(5)
    const aliceBefore = lastSeenOf("alice")
    const bobBefore = lastSeenOf("bob")
    await d.listChannels("s1")
    const aliceAfter = lastSeenOf("alice")
    const bobAfter = lastSeenOf("bob")
    expect(aliceAfter).toBeGreaterThan(aliceBefore)
    expect(bobAfter).toBe(bobBefore)

    // Unregistered session listing agents and missing sessionID.
    expectError(await d.fetchRaw("GET", "/v1/agents?sessionID=ghost"), 404, "not_registered")
    expectError(await d.fetchRaw("GET", "/v1/agents"), 400, "invalid_request")
  })
})

describe("human administration", () => {
  test("human full flow: create, send, mark read, add/remove members, delete and purge", async () => {
    const d = await launchDaemon()
    expect(await d.humanList()).toEqual([])
    await d.register("s1", "Alice")
    await d.register("s2", "Bob")

    // Human-created channel without agents works.
    const solo = await d.humanCreate("Solo")
    expect(solo.createdBy).toBe("human")
    expect(solo.members).toEqual([])
    expect(solo.unread).toBe(0)
    expect(solo.lastSeq).toBe(1)
    expect(solo.lastMessage).toMatchObject({ text: "Channel created by human", from: { kind: "system", name: "system" } })
    const soloMsg = await d.humanSend("Solo", "hello from human")
    expect(soloMsg.seq).toBe(2)
    expect(soloMsg.from).toEqual({ kind: "human", name: "human" })
    expect(soloMsg.from).not.toHaveProperty("alias")
    expect((await d.humanList()).find((c) => c.id === solo.id)!.unread).toBe(0)
    expect((await d.humanHistory("Solo")).messages.map((m) => m.text)).toEqual([
      "Channel created by human",
      "hello from human",
    ])

    const general = await d.humanCreate("General")
    const humanMsg = await d.humanSend("General", "hello agents")
    expect(humanMsg.seq).toBe(2)

    // Human adds a member: cursor = max(0, currentMaxSeq - 20) = 0, then system message.
    const added = await d.humanAddMember("General", "Alice")
    expect(added.added).toBe("Alice")
    const aliceMember = added.channel.members.find((m) => m.alias === "Alice")!
    expect(aliceMember.lastReadSeq).toBe(0)
    const aliceChannels = await d.listChannels("s1")
    const genForAlice = aliceChannels.find((c) => c.id === general.id)!
    expect(genForAlice.unread).toBe(3)
    expect((await d.history("s1", general.id)).messages.at(-1)).toMatchObject({
      kind: "system",
      text: "human added Alice",
      seq: 3,
    })

    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/${general.id}/members`, { alias: "alice" }),
      409,
      "already_member",
    )
    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/${general.id}/members`, { alias: "Ghost" }),
      404,
      "agent_not_found",
    )
    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/nope-nope/members`, { alias: "Alice" }),
      404,
      "not_found",
    )

    // Agent message advances the agent cursor and shows up as human unread.
    const reply = await d.send("s1", general.id, "agent reply")
    expect(reply.seq).toBe(4)
    expect((await d.listChannels("s1")).find((c) => c.id === general.id)!.unread).toBe(0)
    expect((await d.humanList()).find((c) => c.id === general.id)!.unread).toBe(2)

    // Mark read clamps to [0, lastSeq].
    expect(await d.humanMarkRead("General", 999)).toEqual({ channelID: general.id, lastReadSeq: 4 })
    expect((await d.humanList()).find((c) => c.id === general.id)!.unread).toBe(0)
    expect(await d.humanMarkRead("General", -3)).toEqual({ channelID: general.id, lastReadSeq: 0 })
    expect((await d.humanList()).find((c) => c.id === general.id)!.unread).toBe(4)
    expect(await d.humanMarkRead("General", 3.9)).toEqual({ channelID: general.id, lastReadSeq: 3 })
    expect((await d.humanList()).find((c) => c.id === general.id)!.unread).toBe(1)
    expect((await d.humanHistory("General")).channel.unread).toBe(1)
    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/${general.id}/read`, { seq: "many" }),
      400,
      "invalid_request",
    )

    // Human send advances the human cursor.
    const latest = await d.humanSend("General", "latest")
    expect(latest.seq).toBe(5)
    expect((await d.humanList()).find((c) => c.id === general.id)!.unread).toBe(0)

    // Human removes Alice (system message + access revoked).
    const removed = await d.humanRemoveMember("General", "Alice")
    expect(removed.removed).toBe("Alice")
    // The "human removed Alice" system message is unread for the human.
    expect(removed.channel.unread).toBe(1)
    expect((await d.listChannels("s1")).some((c) => c.id === general.id)).toBe(false)
    expectError(await d.fetchRaw("POST", `/v1/channels/${general.id}/messages`, { sessionID: "s1", text: "hi" }), 404, "not_found")
    expect((await d.humanHistory("General")).messages.at(-1)).toMatchObject({
      kind: "system",
      text: "human removed Alice",
      seq: 6,
    })
    expectError(await d.fetchRaw("DELETE", `/v1/human/channels/${general.id}/members/Alice`), 404, "not_found")
    expectError(await d.fetchRaw("DELETE", `/v1/human/channels/${general.id}/members/Ghost`), 404, "not_found")

    // Human adds Bob, then deletes the channel; everything is purged.
    await d.humanAddMember("General", "Bob")
    expect((await d.listChannels("s2")).find((c) => c.id === general.id)!.unread).toBe(7) // seq 1..7 with cursor 0
    const deleted = await d.humanDelete("General")
    expect(deleted).toEqual({ channelID: general.id, deleted: true })

    expect((await d.humanList()).map((c) => c.id)).toEqual([solo.id])
    expect(await d.listChannels("s2")).toEqual([])
    // Bob was still a member when the channel was deleted, so his 404s prove deletion revoked access.
    expectError(await d.fetchRaw("GET", `/v1/channels/${general.id}/messages?sessionID=s2`), 404, "not_found")
    expectError(await d.fetchRaw("GET", `/v1/human/channels/${general.id}/messages`), 404, "not_found")
    expectError(await d.fetchRaw("POST", `/v1/human/channels/${general.id}/messages`, { text: "x" }), 404, "not_found")
    expectError(await d.fetchRaw("DELETE", `/v1/human/channels/${general.id}`), 404, "not_found")

    const counts = d.queryDb((db) => ({
      channels: (db.query("SELECT COUNT(*) AS n FROM channels WHERE id = ?").get(general.id) as { n: number }).n,
      messages: (db.query("SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?").get(general.id) as { n: number }).n,
      members: (db.query("SELECT COUNT(*) AS n FROM members WHERE channel_id = ?").get(general.id) as { n: number }).n,
      reads: (db.query("SELECT COUNT(*) AS n FROM human_reads WHERE channel_id = ?").get(general.id) as { n: number }).n,
    }))
    expect(counts).toEqual({ channels: 0, messages: 0, members: 0, reads: 0 })
  })

  test("enforces the 32 member cap", async () => {
    const d = await launchDaemon()
    const aliases: string[] = []
    for (let i = 0; i < 33; i++) {
      const alias = `agent${String(i).padStart(2, "0")}`
      aliases.push(alias)
      await d.register(`ms${i}`, alias)
    }
    expectError(
      await d.fetchRaw("POST", "/v1/human/channels", { name: "Too Big", members: aliases }),
      400,
      "too_many_members",
    )
    const big = await d.humanCreate("Big", { members: aliases.slice(0, 32) })
    expect(big.members).toHaveLength(32)
    expect(big.members.map((m) => m.alias)).toEqual(aliases.slice(0, 32))
    expect(big.members.every((m) => m.active && !m.listening && m.lastReadSeq === 0)).toBe(true)
    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/${big.id}/members`, { alias: aliases[32] }),
      400,
      "too_many_members",
    )
    // Existing member still reports already_member.
    expectError(
      await d.fetchRaw("POST", `/v1/human/channels/${big.id}/members`, { alias: aliases[0] }),
      409,
      "already_member",
    )
  })
})
