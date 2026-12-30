import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  type AgentInfo,
  type AgentListResult,
  type ApiErrorBody,
  type ChannelDetail,
  type ChannelListResult,
  type ChannelSummary,
  type DaemonEvent,
  type DaemonInfo,
  type DeleteChannelResult,
  type HealthInfo,
  type HistoryOptions,
  type LeaveChannelResult,
  type MarkReadResult,
  type MemberMutationResult,
  type Message,
  type SendMessageInput,
  type WaitOptions,
  type WaitResult,
  type WakeAckResult,
  type WakeClaimResult,
  type WakeInfo,
  type WakeListResult,
  type WakeReleaseResult,
} from "./shared/types.ts"

const REQUEST_TIMEOUT_MS = 15_000
const DAEMON_START_TIMEOUT_MS = 10_000
const DAEMON_POLL_MS = 100

export class DaemonApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message)
    this.name = "DaemonApiError"
    this.code = code
    this.status = status
    this.details = details
  }
}

export function daemonHome(): string {
  return process.env.AGENT_CHANNELS_HOME || join(homedir(), ".local", "share", "agent-channels")
}

export function daemonStatePath(): string {
  return join(daemonHome(), "daemon.json")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms)
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const activeSignal = signal
    const timer = setTimeout(done, ms)
    activeSignal.addEventListener("abort", done, { once: true })
    function done() {
      clearTimeout(timer)
      activeSignal.removeEventListener("abort", done)
      resolve()
    }
  })
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  )
}

async function readDaemonInfo(): Promise<DaemonInfo | undefined> {
  try {
    const raw = await readFile(daemonStatePath(), "utf8")
    const parsed = JSON.parse(raw) as Partial<DaemonInfo>
    if (
      typeof parsed.url !== "string" ||
      typeof parsed.token !== "string" ||
      typeof parsed.pid !== "number"
    ) {
      return undefined
    }
    return parsed as DaemonInfo
  } catch {
    return undefined
  }
}

export async function checkDaemonHealth(info: DaemonInfo, timeoutMs = 700): Promise<boolean> {
  try {
    const response = await fetch(`${info.url}/v1/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response.ok
  } catch {
    return false
  }
}

function spawnDaemon(): void {
  const daemonMain = fileURLToPath(new URL("./daemon/main.ts", import.meta.url))
  const bun = process.env.AGENT_CHANNELS_BUN || "bun"
  const child = spawn(bun, [daemonMain], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  })
  child.on("error", () => {
    // The polling loop in ensureDaemon reports the failure with a useful message.
  })
  child.unref()
}

let starting: Promise<DaemonInfo> | undefined

/**
 * Return connection details for the daemon, starting it when necessary.
 * Concurrent callers within this process share one startup attempt.
 */
export async function ensureDaemon(): Promise<DaemonInfo> {
  const envUrl = process.env.AGENT_CHANNELS_URL
  const envToken = process.env.AGENT_CHANNELS_TOKEN
  if (envUrl && envToken) {
    return {
      url: envUrl.replace(/\/+$/, ""),
      port: 0,
      token: envToken,
      pid: 0,
      startedAt: 0,
      version: "env",
    }
  }

  const existing = await readDaemonInfo()
  if (existing && (await checkDaemonHealth(existing))) return existing

  if (!starting) {
    starting = startDaemon().finally(() => {
      starting = undefined
    })
  }
  return starting
}

async function startDaemon(): Promise<DaemonInfo> {
  spawnDaemon()
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    await sleep(DAEMON_POLL_MS)
    const info = await readDaemonInfo()
    if (info && (await checkDaemonHealth(info, 300))) return info
  }
  throw new DaemonApiError(
    "daemon_unavailable",
    `Could not start the agent-channels daemon. Is "bun" installed and on PATH? State directory: ${daemonHome()}`,
    503,
  )
}

interface RequestOptions {
  signal?: AbortSignal
  /** Overrides the default request timeout; 0 disables it when no signal is given. */
  timeoutMs?: number
}

async function rawRequest<T>(
  info: DaemonInfo,
  method: string,
  path: string,
  body?: unknown,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${info.token}`,
    accept: "application/json",
  }
  if (body !== undefined) headers["content-type"] = "application/json"

  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const signal =
    options.signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined)

  const response = await fetch(`${info.url}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })

  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = undefined
  }

  if (!response.ok) {
    const errorBody = parsed as ApiErrorBody | undefined
    const code = errorBody?.error?.code ?? `http_${response.status}`
    const message = errorBody?.error?.message ?? (text || `Request failed with status ${response.status}`)
    throw new DaemonApiError(code, message, response.status, errorBody?.error?.details)
  }

  return parsed as T
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options: RequestOptions = {},
): Promise<T> {
  const info = await ensureDaemon()
  try {
    return await rawRequest<T>(info, method, path, body, options)
  } catch (error) {
    if (isAbortLike(error, options.signal)) throw error
    // The daemon may have restarted on a new port or with a new token.
    if (error instanceof DaemonApiError && error.status < 500 && error.status !== 401) throw error
    const fresh = await ensureDaemon()
    try {
      return await rawRequest<T>(fresh, method, path, body, options)
    } catch (retryError) {
      if (isAbortLike(retryError, options.signal)) throw retryError
      if (retryError instanceof DaemonApiError) throw retryError
      const message = retryError instanceof Error ? retryError.message : String(retryError)
      throw new DaemonApiError("daemon_unreachable", `agent-channels daemon is unreachable: ${message}`, 503)
    }
  }
}

function encode(value: string): string {
  return encodeURIComponent(value)
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ""
}

function historyQuery(options: HistoryOptions, extra: Record<string, string | number | undefined> = {}): string {
  return query({
    ...extra,
    beforeSeq: options.beforeSeq,
    afterSeq: options.afterSeq,
    limit: options.limit,
  })
}

export class DaemonClient {
  // ---------------------------------------------------------------------------
  // Agent operations (identified by an OpenCode sessionID)
  // ---------------------------------------------------------------------------

  async registerAgent(sessionID: string, alias: string): Promise<AgentInfo> {
    return request<AgentInfo>("POST", "/v1/agents/register", { sessionID, alias })
  }

  async listAgents(sessionID: string, includeInactive = false): Promise<AgentInfo[]> {
    const result = await request<AgentListResult>(
      "GET",
      `/v1/agents${query({ sessionID, all: includeInactive ? 1 : undefined })}`,
    )
    return result.agents
  }

  async heartbeat(sessionID: string): Promise<AgentInfo> {
    return request<AgentInfo>("POST", "/v1/agents/heartbeat", { sessionID })
  }

  async listPendingWakes(): Promise<WakeInfo[]> {
    const result = await request<WakeListResult>("GET", "/v1/wakes/pending")
    return result.wakes
  }

  async claimWake(id: number): Promise<WakeClaimResult> {
    return request<WakeClaimResult>("POST", "/v1/wakes/claim", { id })
  }

  async ackWake(id: number, claimToken: string): Promise<WakeAckResult> {
    return request<WakeAckResult>("POST", "/v1/wakes/ack", { id, claimToken })
  }

  async releaseWake(id: number, claimToken: string): Promise<WakeReleaseResult> {
    return request<WakeReleaseResult>("POST", "/v1/wakes/release", { id, claimToken })
  }

  async createChannel(
    sessionID: string,
    input: { name: string; topic?: string; members?: string[] },
  ): Promise<ChannelSummary> {
    return request<ChannelSummary>("POST", "/v1/channels", {
      sessionID,
      name: input.name,
      topic: input.topic,
      members: input.members,
    })
  }

  async addMember(sessionID: string, channel: string, alias: string): Promise<MemberMutationResult> {
    return request<MemberMutationResult>("POST", `/v1/channels/${encode(channel)}/members`, {
      sessionID,
      alias,
    })
  }

  async leaveChannel(sessionID: string, channel: string): Promise<LeaveChannelResult> {
    return request<LeaveChannelResult>("POST", `/v1/channels/${encode(channel)}/leave`, { sessionID })
  }

  async listChannels(sessionID: string): Promise<ChannelSummary[]> {
    const result = await request<ChannelListResult>("GET", `/v1/channels${query({ sessionID })}`)
    return result.channels
  }

  async history(sessionID: string, channel: string, options: HistoryOptions = {}): Promise<ChannelDetail> {
    return request<ChannelDetail>(
      "GET",
      `/v1/channels/${encode(channel)}/messages${historyQuery(options, { sessionID })}`,
    )
  }

  async sendMessage(sessionID: string, channel: string, input: SendMessageInput): Promise<Message> {
    return request<Message>("POST", `/v1/channels/${encode(channel)}/messages`, {
      sessionID,
      text: input.text,
      kind: input.kind,
      replyTo: input.replyTo,
    })
  }

  async wait(sessionID: string, options: WaitOptions = {}, signal?: AbortSignal): Promise<WaitResult> {
    const requested = Math.round(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    const waitMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(MIN_WAIT_TIMEOUT_MS, requested))
    return request<WaitResult>(
      "POST",
      "/v1/channels/wait",
      {
        sessionID,
        channels: options.channels,
        timeoutMs: waitMs,
      },
      // The daemon answers at waitMs; leave a wide margin for the HTTP round trip.
      { signal, timeoutMs: signal ? 0 : waitMs + 10_000 },
    )
  }

  // ---------------------------------------------------------------------------
  // Human operations (the human is a global participant and administrator)
  // ---------------------------------------------------------------------------

  async humanListChannels(): Promise<ChannelSummary[]> {
    const result = await request<ChannelListResult>("GET", "/v1/human/channels")
    return result.channels
  }

  async humanListAgents(includeInactive = false): Promise<AgentInfo[]> {
    const result = await request<AgentListResult>(
      "GET",
      `/v1/human/agents${query({ all: includeInactive ? 1 : undefined })}`,
    )
    return result.agents
  }

  async humanCreateChannel(input: { name: string; topic?: string; members?: string[] }): Promise<ChannelSummary> {
    return request<ChannelSummary>("POST", "/v1/human/channels", input)
  }

  async humanHistory(channel: string, options: HistoryOptions = {}): Promise<ChannelDetail> {
    return request<ChannelDetail>("GET", `/v1/human/channels/${encode(channel)}/messages${historyQuery(options)}`)
  }

  async humanSendMessage(channel: string, input: SendMessageInput): Promise<Message> {
    return request<Message>("POST", `/v1/human/channels/${encode(channel)}/messages`, input)
  }

  async humanMarkRead(channel: string, seq: number): Promise<MarkReadResult> {
    return request<MarkReadResult>("POST", `/v1/human/channels/${encode(channel)}/read`, { seq })
  }

  async humanAddMember(channel: string, alias: string): Promise<MemberMutationResult> {
    return request<MemberMutationResult>("POST", `/v1/human/channels/${encode(channel)}/members`, { alias })
  }

  async humanRemoveMember(channel: string, alias: string): Promise<MemberMutationResult> {
    return request<MemberMutationResult>(
      "DELETE",
      `/v1/human/channels/${encode(channel)}/members/${encode(alias)}`,
    )
  }

  async humanDeleteChannel(channel: string): Promise<DeleteChannelResult> {
    return request<DeleteChannelResult>("DELETE", `/v1/human/channels/${encode(channel)}`)
  }
}

// -----------------------------------------------------------------------------
// Live events (SSE)
// -----------------------------------------------------------------------------

export interface SubscribeOptions {
  signal: AbortSignal
  onEvent: (event: DaemonEvent) => void
  /** Called every time the stream (re)connects. Use it to resync state. */
  onOpen?: () => void
  onError?: (error: unknown) => void
}

/**
 * Consume daemon SSE events until the signal aborts. Reconnects automatically;
 * events are live-only, so callers must resync in onOpen.
 */
export async function subscribeDaemonEvents(options: SubscribeOptions): Promise<void> {
  const { signal, onEvent, onOpen, onError } = options
  while (!signal.aborted) {
    let info: DaemonInfo | undefined
    try {
      info = await ensureDaemon()
      const response = await fetch(`${info.url}/v1/events`, {
        headers: {
          authorization: `Bearer ${info.token}`,
          accept: "text/event-stream",
        },
        signal,
      })
      if (!response.ok || !response.body) {
        throw new DaemonApiError("events_unavailable", `Event stream failed with status ${response.status}`, response.status)
      }
      onOpen?.()
      await readSse(
        response.body,
        (event) => {
          if (!signal.aborted) onEvent(event)
        },
        signal,
      )
    } catch (error) {
      if (signal.aborted || isAbortLike(error, signal)) return
      onError?.(error)
    }
    if (signal.aborted) return
    await abortableSleep(1_000, signal)
  }
}

function parseSseBlock(block: string): DaemonEvent | undefined {
  let eventName: string | undefined
  const dataLines: string[] = []
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue
    if (rawLine.startsWith("event:")) {
      eventName = rawLine.slice("event:".length).trim()
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice("data:".length).trimStart())
    }
  }
  if (dataLines.length === 0) return undefined
  const raw = dataLines.join("\n")
  try {
    const parsed = JSON.parse(raw) as { type?: string; data?: unknown }
    if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
      return { type: parsed.type as DaemonEvent["type"], data: parsed.data }
    }
    if (eventName) return { type: eventName as DaemonEvent["type"], data: parsed }
  } catch {
    return undefined
  }
  return undefined
}

async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: DaemonEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  if (signal) {
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
  }
  let buffer = ""
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.search(/\r?\n\r?\n/)
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary)
        const match = buffer.slice(boundary).match(/^\r?\n\r?\n/)
        buffer = buffer.slice(boundary + (match?.[0].length ?? 2))
        const event = parseSseBlock(block)
        if (event) onEvent(event)
        boundary = buffer.search(/\r?\n\r?\n/)
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel)
    cancel()
    reader.releaseLock()
  }
}
