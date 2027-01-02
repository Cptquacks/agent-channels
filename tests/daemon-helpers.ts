import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startDaemon } from "../src/daemon/main.ts"
import type { DaemonHandle, StartDaemonOptions } from "../src/daemon/main.ts"
import type { ChannelService } from "../src/daemon/service.ts"
import type {
  AgentInfo,
  ChannelDetail,
  ChannelSummary,
  DaemonInfo,
  DeleteChannelResult,
  LeaveChannelResult,
  MarkReadResult,
  MemberMutationResult,
  Message,
  WaitResult,
  WakeAckResult,
  WakeClaimResult,
  WakeInfo,
  WakeReleaseResult,
} from "../src/shared/types.ts"

export interface ApiResponse<T = unknown> {
  status: number
  data: T
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const activeDaemons: TestDaemon[] = []

export async function cleanupDaemons(): Promise<void> {
  let firstError: unknown
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop()!
    try {
      await daemon.close()
    } catch (error) {
      firstError ??= error
    }
  }
  if (firstError) throw firstError
}

export class TestDaemon {
  readonly info: DaemonInfo
  readonly home: string
  readonly handle: DaemonHandle
  readonly service?: ChannelService
  private closed = false

  constructor(handle: DaemonHandle, home: string, service?: ChannelService) {
    this.handle = handle
    this.info = handle.info
    this.home = home
    this.service = service
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.handle.stop()
    if (this.handle.owned) rmSync(this.home, { recursive: true, force: true })
  }

  async fetchRaw(
    method: string,
    path: string,
    body?: unknown,
    options: { token?: string | null; signal?: AbortSignal; rawBody?: string; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; text: string; data: any }> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    if (options.token !== null) {
      headers.authorization = `Bearer ${options.token ?? this.info.token}`
    }
    let payload: string | undefined
    if (options.rawBody !== undefined) {
      payload = options.rawBody
      headers["content-type"] = "application/json"
    } else if (body !== undefined) {
      payload = JSON.stringify(body)
      headers["content-type"] = "application/json"
    }
    const response = await fetch(`${this.info.url}${path}`, {
      method,
      headers,
      body: payload,
      signal: options.signal,
    })
    const text = await response.text()
    let data: any
    try {
      data = text ? JSON.parse(text) : undefined
    } catch {
      data = undefined
    }
    return { status: response.status, text, data }
  }

  async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchRaw(method, path, body, { signal })
    if (res.status !== 200) {
      throw new Error(`${method} ${path} expected 200, got ${res.status}: ${res.text}`)
    }
    return res.data as T
  }

  async register(sessionID: string, alias: string): Promise<AgentInfo> {
    return this.call<AgentInfo>("POST", "/v1/agents/register", { sessionID, alias })
  }

  async heartbeat(sessionID: string): Promise<AgentInfo> {
    return this.call<AgentInfo>("POST", "/v1/agents/heartbeat", { sessionID })
  }

  async pendingWakes(): Promise<WakeInfo[]> {
    const res = await this.call<{ wakes: WakeInfo[] }>("GET", "/v1/wakes/pending")
    return res.wakes
  }

  async claimWake(id: number): Promise<WakeClaimResult> {
    return this.call<WakeClaimResult>("POST", "/v1/wakes/claim", { id })
  }

  async ackWake(id: number, claimToken: string): Promise<WakeAckResult> {
    return this.call<WakeAckResult>("POST", "/v1/wakes/ack", { id, claimToken })
  }

  async releaseWake(id: number, claimToken: string): Promise<WakeReleaseResult> {
    return this.call<WakeReleaseResult>("POST", "/v1/wakes/release", { id, claimToken })
  }

  async listAgents(sessionID: string, all = false): Promise<AgentInfo[]> {
    const res = await this.call<{ agents: AgentInfo[] }>(
      "GET",
      `/v1/agents?sessionID=${encodeURIComponent(sessionID)}${all ? "&all=1" : ""}`,
    )
    return res.agents
  }

  async createChannel(
    sessionID: string,
    name: string,
    input: { topic?: string; members?: string[] } = {},
  ): Promise<ChannelSummary> {
    return this.call<ChannelSummary>("POST", "/v1/channels", { sessionID, name, ...input })
  }

  async listChannels(sessionID: string): Promise<ChannelSummary[]> {
    const res = await this.call<{ channels: ChannelSummary[] }>(
      "GET",
      `/v1/channels?sessionID=${encodeURIComponent(sessionID)}`,
    )
    return res.channels
  }

  async history(
    sessionID: string,
    channel: string,
    query: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
  ): Promise<ChannelDetail> {
    const params = new URLSearchParams({ sessionID })
    if (query.beforeSeq !== undefined) params.set("beforeSeq", String(query.beforeSeq))
    if (query.afterSeq !== undefined) params.set("afterSeq", String(query.afterSeq))
    if (query.limit !== undefined) params.set("limit", String(query.limit))
    return this.call<ChannelDetail>(
      "GET",
      `/v1/channels/${encodeURIComponent(channel)}/messages?${params.toString()}`,
    )
  }

  async send(
    sessionID: string,
    channel: string,
    text: string,
    extra: { kind?: string; replyTo?: string } = {},
  ): Promise<Message> {
    return this.call<Message>("POST", `/v1/channels/${encodeURIComponent(channel)}/messages`, {
      sessionID,
      text,
      ...extra,
    })
  }

  async wait(
    sessionID: string,
    options: { channels?: string[]; timeoutMs?: number } = {},
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    return this.call<WaitResult>("POST", "/v1/channels/wait", { sessionID, ...options }, signal)
  }

  async addMember(sessionID: string, channel: string, alias: string): Promise<MemberMutationResult> {
    return this.call<MemberMutationResult>(
      "POST",
      `/v1/channels/${encodeURIComponent(channel)}/members`,
      { sessionID, alias },
    )
  }

  async leave(sessionID: string, channel: string): Promise<LeaveChannelResult> {
    return this.call<LeaveChannelResult>(
      "POST",
      `/v1/channels/${encodeURIComponent(channel)}/leave`,
      { sessionID },
    )
  }

  // -------------------------------------------------------------------------
  // Human
  // -------------------------------------------------------------------------

  async humanList(): Promise<ChannelSummary[]> {
    const res = await this.call<{ channels: ChannelSummary[] }>("GET", "/v1/human/channels")
    return res.channels
  }

  async humanCreate(name: string, input: { topic?: string; members?: string[] } = {}): Promise<ChannelSummary> {
    return this.call<ChannelSummary>("POST", "/v1/human/channels", { name, ...input })
  }

  async humanHistory(
    channel: string,
    query: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
  ): Promise<ChannelDetail> {
    const params = new URLSearchParams()
    if (query.beforeSeq !== undefined) params.set("beforeSeq", String(query.beforeSeq))
    if (query.afterSeq !== undefined) params.set("afterSeq", String(query.afterSeq))
    if (query.limit !== undefined) params.set("limit", String(query.limit))
    const qs = params.toString()
    return this.call<ChannelDetail>(
      "GET",
      `/v1/human/channels/${encodeURIComponent(channel)}/messages${qs ? `?${qs}` : ""}`,
    )
  }

  async humanSend(channel: string, text: string, extra: { kind?: string; replyTo?: string } = {}): Promise<Message> {
    return this.call<Message>("POST", `/v1/human/channels/${encodeURIComponent(channel)}/messages`, {
      text,
      ...extra,
    })
  }

  async humanMarkRead(channel: string, seq: number): Promise<MarkReadResult> {
    return this.call<MarkReadResult>(
      "POST",
      `/v1/human/channels/${encodeURIComponent(channel)}/read`,
      { seq },
    )
  }

  async humanAddMember(channel: string, alias: string): Promise<MemberMutationResult> {
    return this.call<MemberMutationResult>(
      "POST",
      `/v1/human/channels/${encodeURIComponent(channel)}/members`,
      { alias },
    )
  }

  async humanRemoveMember(channel: string, alias: string): Promise<MemberMutationResult> {
    return this.call<MemberMutationResult>(
      "DELETE",
      `/v1/human/channels/${encodeURIComponent(channel)}/members/${encodeURIComponent(alias)}`,
    )
  }

  async humanDelete(channel: string): Promise<DeleteChannelResult> {
    return this.call<DeleteChannelResult>("DELETE", `/v1/human/channels/${encodeURIComponent(channel)}`)
  }

  // -------------------------------------------------------------------------
  // Test utilities
  // -------------------------------------------------------------------------

  async backdateAlias(alias: string, ageMs: number): Promise<void> {
    this.queryDb((db) => {
      const result = db
        .query("UPDATE agents SET last_seen = ? WHERE alias_lower = ?")
        .run(Date.now() - ageMs, alias.toLowerCase())
      if (result.changes !== 1) {
        throw new Error(`backdateAlias: expected 1 row for "${alias}", updated ${result.changes}`)
      }
    })
  }

  queryDb<T>(fn: (db: Database) => T): T {
    const db = new Database(join(this.home, "channels.db"))
    try {
      db.exec("PRAGMA busy_timeout = 5000;")
      return fn(db)
    } finally {
      db.close()
    }
  }

  async waitListening(
    alias: string,
    sessionID: string,
    expected = true,
    timeoutMs = 2000,
    pollSessionID = sessionID,
  ): Promise<void> {
    await waitFor(
      async () => {
        const res = await this.fetchRaw("GET", `/v1/agents?sessionID=${encodeURIComponent(pollSessionID)}&all=1`)
        if (res.status !== 200) return false
        const agent = (res.data as { agents: AgentInfo[] }).agents.find(
          (a) => a.alias.toLowerCase() === alias.toLowerCase(),
        )
        return agent?.listening === expected
      },
      timeoutMs,
      `${alias} listening=${expected}`,
    )
  }

  async waitWaiters(alias: string, count: number, timeoutMs = 2000): Promise<void> {
    if (!this.service) throw new Error("waitWaiters requires an owned in-process daemon service")
    await waitFor(() => this.service!.waiterCount(alias) === count, timeoutMs, `${alias} waiters=${count}`)
  }

  waitersCount(alias?: string): number {
    if (!this.service) throw new Error("waitersCount requires an owned in-process daemon service")
    return this.service.waiterCount(alias)
  }
}

export async function launchDaemon(
  overrides: Partial<StartDaemonOptions> = {},
  existingHome?: string,
): Promise<TestDaemon> {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), "agent-channels-test-"))
  let service: ChannelService | undefined
  const handle = await startDaemon({
    home,
    minWaitMs: 10,
    maxWaitMs: 400,
    defaultWaitMs: 300,
    idleHeartbeatMs: 60,
    ...overrides,
    onService: (value) => {
      service = value
      overrides.onService?.(value)
    },
  })
  const daemon = new TestDaemon(handle, home, service)
  activeDaemons.push(daemon)
  return daemon
}

export function expectError(res: { status: number; data: any }, status: number, code: string): void {
  expect(res.status).toBe(status)
  expect(res.data?.error?.code).toBe(code)
  expect(typeof res.data?.error?.message).toBe("string")
}
