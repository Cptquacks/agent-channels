import { afterEach, describe, expect, test } from "bun:test"
import plugin from "../src/index.ts"
import { cleanupDaemons, launchDaemon, waitFor } from "./daemon-helpers.ts"

type PluginContext = Parameters<typeof plugin.setup>[0]
type Tool = { execute: (input: unknown, context: unknown) => Promise<{ content: string }> }

interface PromptCall {
  sessionID: string
  text: string
  delivery: string
}

function createMockContext(options: { ownedSessions: string[]; failOnce?: Set<string> }) {
  const owned = new Set(options.ownedSessions)
  const failOnce = options.failOnce ?? new Set<string>()
  const prompts: PromptCall[] = []
  const tools = new Map<string, Tool>()
  const ctx = {
    tool: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          add: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
          list: () => [],
          get: () => undefined,
          namespace: () => {},
          update: () => {},
          remove: () => {},
        })
        return { dispose: async () => {} }
      },
    },
    skill: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          add: () => {},
          list: () => [],
          get: () => undefined,
          update: () => {},
          remove: () => {},
        })
        return { dispose: async () => {} }
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (!owned.has(sessionID)) throw new Error(`session ${sessionID} not found on this server`)
        return { id: sessionID }
      },
      prompt: async (input: PromptCall) => {
        if (failOnce.delete(input.sessionID)) throw new Error("temporary prompt failure")
        prompts.push(input)
        return {}
      },
    },
  } as unknown as PluginContext
  return { ctx, prompts, failOnce, tools }
}

describe("plugin wake delivery", () => {
  const cleanups: Array<() => Promise<void> | void> = []
  const savedEnv = {
    home: process.env.AGENT_CHANNELS_HOME,
    url: process.env.AGENT_CHANNELS_URL,
    token: process.env.AGENT_CHANNELS_TOKEN,
  }

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
    await cleanupDaemons()
    if (savedEnv.home === undefined) delete process.env.AGENT_CHANNELS_HOME
    else process.env.AGENT_CHANNELS_HOME = savedEnv.home
    if (savedEnv.url === undefined) delete process.env.AGENT_CHANNELS_URL
    else process.env.AGENT_CHANNELS_URL = savedEnv.url
    if (savedEnv.token === undefined) delete process.env.AGENT_CHANNELS_TOKEN
    else process.env.AGENT_CHANNELS_TOKEN = savedEnv.token
  })

  test("wakes only the owning server, deduplicates, steers human/request messages and retries failures", async () => {
    const d = await launchDaemon()
    process.env.AGENT_CHANNELS_HOME = d.home
    delete process.env.AGENT_CHANNELS_URL
    delete process.env.AGENT_CHANNELS_TOKEN

    const alice = createMockContext({ ownedSessions: ["s-alice"] })
    const bob = createMockContext({ ownedSessions: ["s-bob"] })
    for (const mock of [alice, bob]) {
      const cleanup = await plugin.setup(mock.ctx)
      if (cleanup) cleanups.push(cleanup)
    }

    const call = async (mock: ReturnType<typeof createMockContext>, sessionID: string, name: string, input: unknown) => {
      const tool = mock.tools.get(name)
      if (!tool) throw new Error(`missing tool ${name}`)
      return tool.execute(input, {
        sessionID,
        signal: new AbortController().signal,
        progress: async () => {},
      })
    }

    await call(alice, "s-alice", "agent_register", { alias: "Alice" })
    await call(bob, "s-bob", "agent_register", { alias: "Bob" })
    await call(alice, "s-alice", "channel_create", { name: "Wake Test", members: ["Bob"] })

    await waitFor(() => bob.prompts.length === 1, 2_000, "Bob creation wake")
    expect(bob.prompts[0]).toMatchObject({ sessionID: "s-bob", delivery: "queue" })
    expect(bob.prompts[0]!.text).toContain("#Wake Test")
    expect(bob.prompts[0]!.text).toContain("channel_wait")
    expect(alice.prompts).toHaveLength(0)
    expect(await d.pendingWakes()).toEqual([])

    const channels = await d.humanList()
    const channel = channels.find((item) => item.name === "Wake Test")!
    await d.humanSend(channel.id, "human ping")
    await waitFor(() => alice.prompts.length === 1 && bob.prompts.length === 2, 2_000, "human wake")
    expect(alice.prompts[0]).toMatchObject({ sessionID: "s-alice", delivery: "steer" })
    expect(bob.prompts[1]).toMatchObject({ sessionID: "s-bob", delivery: "steer" })
    expect(bob.prompts[1]!.text).toContain("human")
    expect(await d.pendingWakes()).toEqual([])

    await call(alice, "s-alice", "channel_send", { channel: channel.id, text: "need reply", kind: "request" })
    await waitFor(() => bob.prompts.length === 3, 2_000, "request wake")
    expect(bob.prompts[2]).toMatchObject({ sessionID: "s-bob", delivery: "steer" })
    expect(alice.prompts).toHaveLength(1)
    expect(await d.pendingWakes()).toEqual([])

    await call(bob, "s-bob", "channel_send", { channel: channel.id, text: "reply", kind: "reply" })
    await waitFor(() => alice.prompts.length === 2, 2_000, "reply wake")
    expect(alice.prompts[1]).toMatchObject({ sessionID: "s-alice", delivery: "queue" })
    expect(await d.pendingWakes()).toEqual([])

    // A transient prompt failure releases the wake and retries after a short backoff.
    bob.failOnce.add("s-bob")
    await d.humanSend(channel.id, "retry ping")
    await waitFor(() => alice.prompts.length === 3, 2_000, "human wake while Bob fails")
    await waitFor(() => bob.prompts.length === 4, 4_000, "Bob retry wake")
    expect(bob.prompts[3]).toMatchObject({ sessionID: "s-bob", delivery: "steer" })
    expect(bob.prompts[3]!.text).toContain("#Wake Test")
    expect(await d.pendingWakes()).toEqual([])
  }, 10_000)
})
