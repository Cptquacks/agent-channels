import { randomBytes, randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import {
  ALIAS_TTL_MS,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_WAIT_TIMEOUT_MS,
  HUMAN_NAME,
  MAX_CHANNEL_MEMBERS,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_HISTORY_LIMIT,
  MAX_MESSAGE_LENGTH,
  MAX_TOPIC_LENGTH,
  MAX_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  RECENT_CONTEXT_MESSAGES,
  SYSTEM_NAME,
  WAKE_CLAIM_TIMEOUT_MS,
} from "../shared/types.ts"
import type {
  AgentInfo,
  ChannelDetail,
  ChannelSummary,
  DaemonEvent,
  DaemonEventType,
  DeleteChannelResult,
  LeaveChannelResult,
  MarkReadResult,
  MemberInfo,
  MemberMutationResult,
  Message,
  MessageKind,
  MessageSender,
  StoredMessageKind,
  WaitMessage,
  WaitNotice,
  WaitResult,
  WakeAckResult,
  WakeClaimResult,
  WakeInfo,
  WakeReleaseResult,
} from "../shared/types.ts"
import type { AgentRow, ChannelRow, MemberWithAgentRow, MessageRow } from "./db.ts"

interface WakeJoinRow {
  wake_id: number
  wake_created_at: number
  alias_lower: string
  channel_name: string
  session_id: string
  agent_alias: string
  id: string
  channel_id: string
  seq: number
  from_kind: string
  from_alias: string | null
  from_name: string
  kind: string
  text: string
  reply_to: string | null
  created_at: number
}

export class ServiceError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = "ServiceError"
    this.status = status
    this.code = code
    this.details = details
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new ServiceError(400, code, message, details)
export const notFound = (code: string, message: string, details?: unknown) =>
  new ServiceError(404, code, message, details)
export const conflict = (code: string, message: string, details?: unknown) =>
  new ServiceError(409, code, message, details)

export interface ServiceConfig {
  minWaitMs: number
  maxWaitMs: number
  defaultWaitMs: number
}

export function defaultServiceConfig(): ServiceConfig {
  return {
    minWaitMs: MIN_WAIT_TIMEOUT_MS,
    maxWaitMs: MAX_WAIT_TIMEOUT_MS,
    defaultWaitMs: DEFAULT_WAIT_TIMEOUT_MS,
  }
}

export interface HistoryQuery {
  beforeSeq?: number
  afterSeq?: number
  limit?: number
}

interface AgentPrincipal {
  kind: "agent"
  agent: AgentRow
}

interface HumanPrincipal {
  kind: "human"
}

type Principal = AgentPrincipal | HumanPrincipal

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface Waiter {
  id: string
  aliasLower: string
  scope: Set<string> | null
  notices: WaitNotice[]
  done: boolean
  expired: boolean
  timer: ReturnType<typeof setTimeout>
  deferred: Deferred<WaitResult>
  abortCleanup?: () => void
}

interface CollectedUnread {
  messages: WaitMessage[]
  maxSeqByChannel: Map<string, number>
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
const VALID_MESSAGE_KINDS: MessageKind[] = ["message", "request", "reply", "status"]
const MAX_ALIAS_LENGTH = 32

export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function rowToMessage(row: MessageRow): Message {
  const from: MessageSender =
    row.from_kind === "agent"
      ? { kind: "agent", alias: row.from_alias ?? row.from_name, name: row.from_alias ?? row.from_name }
      : row.from_kind === "human"
        ? { kind: "human", name: HUMAN_NAME }
        : { kind: "system", name: SYSTEM_NAME }
  const message: Message = {
    id: row.id,
    channelID: row.channel_id,
    seq: row.seq,
    from,
    kind: row.kind as StoredMessageKind,
    text: row.text,
    createdAt: row.created_at,
  }
  if (row.reply_to) message.replyTo = row.reply_to
  return message
}

function wakeRowToInfo(row: WakeJoinRow): WakeInfo {
  return {
    id: row.wake_id,
    messageID: row.id,
    channelID: row.channel_id,
    channelName: row.channel_name,
    alias: row.agent_alias,
    sessionID: row.session_id,
    message: rowToMessage({
      id: row.id,
      channel_id: row.channel_id,
      seq: row.seq,
      from_kind: row.from_kind,
      from_alias: row.from_alias,
      from_name: row.from_name,
      kind: row.kind,
      text: row.text,
      reply_to: row.reply_to,
      created_at: row.created_at,
    }),
    createdAt: row.wake_created_at,
  }
}

export class ChannelService {
  readonly config: ServiceConfig
  private readonly db: Database
  private readonly listeners = new Set<(event: DaemonEvent) => void>()
  private readonly waiters = new Map<string, Waiter>()
  private readonly locks = new Map<string, Promise<void>>()

  constructor(db: Database, config: Partial<ServiceConfig> = {}) {
    this.db = db
    this.config = { ...defaultServiceConfig(), ...config }
  }

  // ---------------------------------------------------------------------------
  // Clock & events
  // ---------------------------------------------------------------------------

  private now(): number {
    return Date.now()
  }

  /** Number of active long-poll waiters, optionally filtered by alias. */
  waiterCount(alias?: string): number {
    const aliasLower = alias?.toLowerCase()
    let count = 0
    for (const waiter of this.waiters.values()) {
      if (waiter.done) continue
      if (aliasLower !== undefined && waiter.aliasLower !== aliasLower) continue
      count += 1
    }
    return count
  }

  subscribe(listener: (event: DaemonEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(type: DaemonEventType, data: unknown): void {
    const event: DaemonEvent = { type, data }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // A broken listener must never break a mutation.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Per-agent serialization
  // ---------------------------------------------------------------------------

  private runExclusive<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(key, tail)
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key)
    })
    return run
  }

  // ---------------------------------------------------------------------------
  // Validation helpers
  // ---------------------------------------------------------------------------

  private validateAlias(raw: unknown): string {
    if (typeof raw !== "string") throw badRequest("invalid_alias", "alias must be a string")
    const alias = raw.trim()
    if (alias.length === 0) throw badRequest("invalid_alias", "alias must not be empty")
    if (alias.length > MAX_ALIAS_LENGTH) {
      throw badRequest("invalid_alias", `alias must be at most ${MAX_ALIAS_LENGTH} characters`)
    }
    if (CONTROL_CHARS.test(alias)) {
      throw badRequest("invalid_alias", "alias must not contain control characters")
    }
    const lower = alias.toLowerCase()
    if (lower === HUMAN_NAME || lower === SYSTEM_NAME) {
      throw badRequest("invalid_alias", `alias "${alias}" is reserved`)
    }
    return alias
  }

  private validateSessionID(raw: unknown): string {
    if (typeof raw !== "string" || raw.length === 0) {
      throw badRequest("invalid_request", "sessionID is required")
    }
    return raw
  }

  private validateChannelName(raw: unknown): string {
    if (typeof raw !== "string") throw badRequest("invalid_channel_name", "Channel name must be a string")
    const name = raw.trim()
    if (name.length === 0) throw badRequest("invalid_channel_name", "Channel name must not be empty")
    if (name.length > MAX_CHANNEL_NAME_LENGTH) {
      throw badRequest("invalid_channel_name", `Channel name must be at most ${MAX_CHANNEL_NAME_LENGTH} characters`)
    }
    return name
  }

  private validateTopic(raw: unknown): string {
    if (raw === undefined || raw === null) return ""
    if (typeof raw !== "string") throw badRequest("invalid_topic", "Channel topic must be a string")
    const topic = raw.trim()
    if (topic.length > MAX_TOPIC_LENGTH) {
      throw badRequest("invalid_topic", `Channel topic must be at most ${MAX_TOPIC_LENGTH} characters`)
    }
    return topic
  }

  // ---------------------------------------------------------------------------
  // DB row helpers
  // ---------------------------------------------------------------------------

  private getAgentBySession(sessionID: string): AgentRow | null {
    return (this.db.query("SELECT * FROM agents WHERE session_id = ?").get(sessionID) as AgentRow | null) ?? null
  }

  private getAgentByAlias(aliasLower: string): AgentRow | null {
    return (this.db.query("SELECT * FROM agents WHERE alias_lower = ?").get(aliasLower) as AgentRow | null) ?? null
  }

  private getChannel(id: string): ChannelRow | null {
    return (this.db.query("SELECT * FROM channels WHERE id = ?").get(id) as ChannelRow | null) ?? null
  }

  private touchAgent(aliasLower: string, now: number): void {
    this.db.query("UPDATE agents SET last_seen = ? WHERE alias_lower = ?").run(now, aliasLower)
  }

  private isListening(aliasLower: string): boolean {
    for (const waiter of this.waiters.values()) {
      if (!waiter.done && waiter.aliasLower === aliasLower) return true
    }
    return false
  }

  private isListeningForChannel(aliasLower: string, channelID: string): boolean {
    for (const waiter of this.waiters.values()) {
      if (waiter.done || waiter.aliasLower !== aliasLower) continue
      if (waiter.scope === null || waiter.scope.has(channelID)) return true
    }
    return false
  }

  private isAgentActive(row: AgentRow, now: number): boolean {
    return now - row.last_seen <= ALIAS_TTL_MS || this.isListening(row.alias_lower)
  }

  private agentInfo(row: AgentRow, now: number): AgentInfo {
    const listening = this.isListening(row.alias_lower)
    return {
      alias: row.alias,
      createdAt: row.created_at,
      lastSeen: row.last_seen,
      active: now - row.last_seen <= ALIAS_TTL_MS || listening,
      listening,
    }
  }

  private requireAgent(sessionIDRaw: unknown): AgentRow {
    const sessionID = this.validateSessionID(sessionIDRaw)
    const agent = this.getAgentBySession(sessionID)
    if (!agent) {
      throw notFound(
        "not_registered",
        "This session is not registered with the agent-channels daemon. Call agent_register first to claim an alias.",
      )
    }
    return agent
  }

  private generateChannelId(name: string): string {
    const base = slugify(name) || "channel"
    for (let i = 0; i < 100; i++) {
      const id = `${base}-${randomBytes(2).toString("hex")}`
      if (!this.getChannel(id)) return id
    }
    throw new ServiceError(500, "internal_error", "Could not allocate a unique channel id")
  }

  private insertMessageRow(input: {
    channelID: string
    seq: number
    from: MessageSender
    kind: StoredMessageKind
    text: string
    createdAt: number
    replyTo?: string
  }): Message {
    const id = `msg_${randomUUID()}`
    this.db
      .query(
        "INSERT INTO messages (id, channel_id, seq, from_kind, from_alias, from_name, kind, text, reply_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.channelID,
        input.seq,
        input.from.kind,
        input.from.alias ?? null,
        input.from.name,
        input.kind,
        input.text,
        input.replyTo ?? null,
        input.createdAt,
      )
    const message: Message = {
      id,
      channelID: input.channelID,
      seq: input.seq,
      from: input.from,
      kind: input.kind,
      text: input.text,
      createdAt: input.createdAt,
    }
    if (input.replyTo) message.replyTo = input.replyTo
    return message
  }

  private appendSystemMessage(channelID: string, seq: number, text: string, now: number): Message {
    return this.insertMessageRow({
      channelID,
      seq,
      from: { kind: "system", name: SYSTEM_NAME },
      kind: "system",
      text,
      createdAt: now,
    })
  }

  // ---------------------------------------------------------------------------
  // Channel reference resolution
  // ---------------------------------------------------------------------------

  private accessibleChannels(principal: Principal): ChannelRow[] {
    if (principal.kind === "human") {
      return this.db.query("SELECT * FROM channels").all() as ChannelRow[]
    }
    return this.db
      .query(
        "SELECT c.* FROM channels c JOIN members m ON m.channel_id = c.id WHERE m.alias_lower = ? ORDER BY m.id ASC",
      )
      .all(principal.agent.alias_lower) as ChannelRow[]
  }

  private resolveChannelRef(refRaw: string, principal: Principal): ChannelRow {
    const ref = refRaw.trim()
    if (!ref) throw notFound("not_found", "Channel not found")
    const accessible = this.accessibleChannels(principal)
    const byID = accessible.find((c) => c.id === refRaw)
    if (byID) return byID
    const lower = ref.toLowerCase()
    const refSlug = slugify(ref)
    const candidates = accessible.filter((c) => {
      if (c.name.toLowerCase() === lower) return true
      const nameSlug = slugify(c.name)
      return refSlug !== "" && nameSlug !== "" && nameSlug === refSlug
    })
    if (candidates.length === 1) return candidates[0]!
    if (candidates.length > 1) {
      const ids = candidates.map((c) => c.id)
      throw conflict(
        "channel_ambiguous",
        `Channel reference "${ref}" is ambiguous; matching channels: ${ids.join(", ")}`,
        { candidates: ids },
      )
    }
    throw notFound("not_found", `Channel "${ref}" not found`)
  }

  private resolveChannelForAgent(agent: AgentRow, ref: string): ChannelRow {
    return this.resolveChannelRef(ref, { kind: "agent", agent })
  }

  // ---------------------------------------------------------------------------
  // Summaries
  // ---------------------------------------------------------------------------

  private getHumanCursor(channelID: string): number {
    const row = this.db.query("SELECT last_read_seq FROM human_reads WHERE channel_id = ?").get(channelID) as
      | { last_read_seq: number }
      | null
    return row?.last_read_seq ?? 0
  }

  private getAgentCursor(channelID: string, aliasLower: string): number {
    const row = this.db
      .query("SELECT last_read_seq FROM members WHERE channel_id = ? AND alias_lower = ?")
      .get(channelID, aliasLower) as { last_read_seq: number } | null
    return row?.last_read_seq ?? 0
  }

  private getSummary(channel: ChannelRow, principal: Principal, now: number): ChannelSummary {
    const memberRows = this.db
      .query(
        `SELECT m.id, m.channel_id, m.alias_lower, m.alias, m.joined_at, m.last_read_seq,
                a.alias AS agent_alias, a.last_seen AS agent_last_seen
         FROM members m LEFT JOIN agents a ON a.alias_lower = m.alias_lower
         WHERE m.channel_id = ? ORDER BY m.id ASC`,
      )
      .all(channel.id) as MemberWithAgentRow[]
    const members: MemberInfo[] = memberRows.map((row) => {
      const listening = this.isListening(row.alias_lower)
      const active = row.agent_last_seen != null && (now - row.agent_last_seen <= ALIAS_TTL_MS || listening)
      return {
        alias: row.agent_alias ?? row.alias,
        joinedAt: row.joined_at,
        lastReadSeq: row.last_read_seq,
        active,
        listening,
      }
    })
    const cursor =
      principal.kind === "human" ? this.getHumanCursor(channel.id) : this.getAgentCursor(channel.id, principal.agent.alias_lower)
    const countRow = this.db
      .query("SELECT COUNT(*) AS count FROM messages WHERE channel_id = ? AND seq > ?")
      .get(channel.id, cursor) as { count: number } | null
    const unread = countRow?.count ?? 0
    const lastRow = this.db
      .query("SELECT * FROM messages WHERE channel_id = ? ORDER BY seq DESC LIMIT 1")
      .get(channel.id) as MessageRow | null
    const summary: ChannelSummary = {
      id: channel.id,
      name: channel.name,
      topic: channel.topic,
      createdBy: channel.created_by,
      createdAt: channel.created_at,
      members,
      lastSeq: channel.last_seq,
      unread,
    }
    if (lastRow) summary.lastMessage = rowToMessage(lastRow)
    return summary
  }

  private listSummaries(principal: Principal, now: number): ChannelSummary[] {
    const rows =
      principal.kind === "human"
        ? (this.db
            .query(
              `SELECT c.* FROM channels c
               LEFT JOIN (
                 SELECT channel_id, MAX(created_at) AS last_created_at FROM messages GROUP BY channel_id
               ) m ON m.channel_id = c.id
               ORDER BY COALESCE(m.last_created_at, c.created_at) DESC, c.created_at DESC, c.id ASC`,
            )
            .all() as ChannelRow[])
        : (this.db
            .query(
              `SELECT c.* FROM channels c
               JOIN members mem ON mem.channel_id = c.id AND mem.alias_lower = ?
               LEFT JOIN (
                 SELECT channel_id, MAX(created_at) AS last_created_at FROM messages GROUP BY channel_id
               ) m ON m.channel_id = c.id
               ORDER BY COALESCE(m.last_created_at, c.created_at) DESC, c.created_at DESC, c.id ASC`,
            )
            .all(principal.agent.alias_lower) as ChannelRow[])
    return rows.map((row) => this.getSummary(row, principal, now))
  }

  // ---------------------------------------------------------------------------
  // Agents
  // ---------------------------------------------------------------------------

  private emitAgentInfo(type: DaemonEventType, row: AgentRow, now: number): void {
    this.emit(type, this.agentInfo(row, now))
  }

  private emitPresenceIfChanged(aliasLower: string, wasListening: boolean, now: number): void {
    const listening = this.isListening(aliasLower)
    if (listening === wasListening) return
    const row = this.getAgentByAlias(aliasLower)
    if (!row) return
    const info = this.agentInfo(row, now)
    this.emit("presence.updated", info)
    this.emit("agent.updated", info)
  }

  registerAgent(input: Record<string, unknown>): AgentInfo {
    const sessionID = this.validateSessionID(input.sessionID)
    const alias = this.validateAlias(input.alias)
    const aliasLower = alias.toLowerCase()
    const now = this.now()

    const outcome = this.db.transaction((): { info: AgentInfo; changed: boolean } => {
      const bySession = this.getAgentBySession(sessionID)
      if (bySession) {
        if (bySession.alias_lower === aliasLower) {
          this.touchAgent(aliasLower, now)
          const updated = this.getAgentByAlias(aliasLower)!
          return { info: this.agentInfo(updated, now), changed: true }
        }
        throw conflict(
          "session_already_registered",
          `This session is already registered as "${bySession.alias}". Use that alias or a new session.`,
          { alias: bySession.alias },
        )
      }
      const byAlias = this.getAgentByAlias(aliasLower)
      if (byAlias) {
        const active = now - byAlias.last_seen <= ALIAS_TTL_MS || this.isListening(aliasLower)
        if (active) {
          throw conflict("alias_taken", `Alias "${byAlias.alias}" is already in use by another active session.`)
        }
        this.db
          .query("UPDATE agents SET session_id = ?, alias = ?, created_at = ?, last_seen = ? WHERE alias_lower = ?")
          .run(sessionID, alias, now, now, aliasLower)
        this.db.query("UPDATE members SET alias = ? WHERE alias_lower = ?").run(alias, aliasLower)
        const updated = this.getAgentByAlias(aliasLower)!
        return { info: this.agentInfo(updated, now), changed: true }
      }
      this.db
        .query("INSERT INTO agents (alias_lower, alias, session_id, created_at, last_seen) VALUES (?, ?, ?, ?, ?)")
        .run(aliasLower, alias, sessionID, now, now)
      const created = this.getAgentByAlias(aliasLower)!
      return { info: this.agentInfo(created, now), changed: true }
    })()

    if (outcome.changed) {
      const row = this.getAgentByAlias(aliasLower)
      if (row) this.emitAgentInfo("agent.updated", row, now)
    }
    return outcome.info
  }

  listAgents(sessionID: unknown, includeAll: boolean): AgentInfo[] {
    const agent = this.requireAgent(sessionID)
    const now = this.now()
    this.touchAgent(agent.alias_lower, now)
    const rows = this.db.query("SELECT * FROM agents ORDER BY alias_lower ASC").all() as AgentRow[]
    const infos = rows.map((row) => this.agentInfo(row, now))
    return includeAll ? infos : infos.filter((info) => info.active)
  }

  listAgentsAsHuman(includeAll: boolean): AgentInfo[] {
    const now = this.now()
    const rows = this.db.query("SELECT * FROM agents ORDER BY alias_lower ASC").all() as AgentRow[]
    const infos = rows.map((row) => this.agentInfo(row, now))
    return includeAll ? infos : infos.filter((info) => info.active)
  }

  heartbeat(sessionIDRaw: unknown): AgentInfo {
    const agent = this.requireAgent(sessionIDRaw)
    const now = this.now()
    const wasActive = this.isAgentActive(agent, now)
    this.touchAgent(agent.alias_lower, now)
    const updated = this.getAgentByAlias(agent.alias_lower)!
    const info = this.agentInfo(updated, now)
    if (!wasActive && info.active) this.emit("agent.updated", info)
    return info
  }

  // ---------------------------------------------------------------------------
  // Wake queue
  // ---------------------------------------------------------------------------

  private wakeSelectSQL(where: string): string {
    return `SELECT w.id AS wake_id, w.created_at AS wake_created_at, w.alias_lower,
                   m.id, m.channel_id, m.seq, m.from_kind, m.from_alias, m.from_name,
                   m.kind, m.text, m.reply_to, m.created_at,
                   c.name AS channel_name, a.session_id AS session_id, a.alias AS agent_alias
            FROM wakes w
            JOIN messages m ON m.id = w.message_id
            JOIN channels c ON c.id = w.channel_id
            JOIN agents a ON a.alias_lower = w.alias_lower
            WHERE ${where}`
  }

  private getWakeJoinRow(id: number): WakeJoinRow | null {
    return (this.db.query(this.wakeSelectSQL("w.id = ?")).get(id) as WakeJoinRow | null) ?? null
  }

  listPendingWakes(): WakeInfo[] {
    const cutoff = this.now() - WAKE_CLAIM_TIMEOUT_MS
    const rows = this.db
      .query(
        `${this.wakeSelectSQL("(w.claimed_at IS NULL OR w.claimed_at < ?)")}
         ORDER BY w.id DESC LIMIT 200`,
      )
      .all(cutoff) as WakeJoinRow[]
    return rows.map(wakeRowToInfo)
  }

  private validateWakeID(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
      throw badRequest("invalid_request", "id must be a positive integer")
    }
    return raw
  }

  private validateClaimToken(raw: unknown): string {
    if (typeof raw !== "string" || raw.length === 0) {
      throw badRequest("invalid_request", "claimToken is required")
    }
    return raw
  }

  claimWake(idRaw: unknown): WakeClaimResult {
    const id = this.validateWakeID(idRaw)
    const now = this.now()
    return this.db.transaction((): WakeClaimResult => {
      const row = this.getWakeJoinRow(id)
      if (!row) return { claimed: false }
      const member = this.db
        .query("SELECT 1 AS x FROM members WHERE channel_id = ? AND alias_lower = ?")
        .get(row.channel_id, row.alias_lower) as { x: number } | null
      if (!member || this.isListeningForChannel(row.alias_lower, row.channel_id)) {
        this.db.query("DELETE FROM wakes WHERE id = ?").run(id)
        return { claimed: false }
      }
      const state = this.db.query("SELECT claimed_at FROM wakes WHERE id = ?").get(id) as
        | { claimed_at: number | null }
        | null
      if (!state) return { claimed: false }
      if (state.claimed_at !== null && now - state.claimed_at < WAKE_CLAIM_TIMEOUT_MS) {
        return { claimed: false }
      }
      const claimToken = randomUUID()
      this.db
        .query("UPDATE wakes SET claimed_at = ?, claim_token = ? WHERE id = ?")
        .run(now, claimToken, id)
      return { claimed: true, claimToken, wake: wakeRowToInfo(row) }
    })()
  }

  ackWake(idRaw: unknown, claimTokenRaw: unknown): WakeAckResult {
    const id = this.validateWakeID(idRaw)
    const claimToken = this.validateClaimToken(claimTokenRaw)
    const result = this.db.query("DELETE FROM wakes WHERE id = ? AND claim_token = ?").run(id, claimToken)
    return { acked: result.changes > 0 }
  }

  releaseWake(idRaw: unknown, claimTokenRaw: unknown): WakeReleaseResult {
    const id = this.validateWakeID(idRaw)
    const claimToken = this.validateClaimToken(claimTokenRaw)
    const result = this.db
      .query("UPDATE wakes SET claimed_at = NULL, claim_token = NULL WHERE id = ? AND claim_token = ?")
      .run(id, claimToken)
    return { released: result.changes > 0 }
  }

  private clearWakesForRead(aliasLower: string, channelID: string, seq: number): void {
    this.db
      .query(
        `DELETE FROM wakes
         WHERE alias_lower = ? AND channel_id = ?
           AND message_id IN (SELECT id FROM messages WHERE channel_id = ? AND seq <= ?)`,
      )
      .run(aliasLower, channelID, channelID, seq)
  }

  private enqueueWakes(message: Message, options: { excludeAliasLower?: string } = {}): number {
    const channel = this.getChannel(message.channelID)
    if (!channel) return 0
    const members = this.db
      .query(
        `SELECT m.alias_lower, a.session_id
         FROM members m JOIN agents a ON a.alias_lower = m.alias_lower
         WHERE m.channel_id = ?`,
      )
      .all(channel.id) as Array<{ alias_lower: string; session_id: string }>
    const senderAlias = message.from.kind === "agent" ? message.from.alias?.toLowerCase() : undefined
    const now = this.now()
    let enqueued = 0
    for (const member of members) {
      if (member.alias_lower === senderAlias) continue
      if (member.alias_lower === options.excludeAliasLower) continue
      if (this.isListeningForChannel(member.alias_lower, channel.id)) continue
      const result = this.db
        .query("INSERT OR IGNORE INTO wakes (message_id, channel_id, alias_lower, created_at) VALUES (?, ?, ?, ?)")
        .run(message.id, channel.id, member.alias_lower, now)
      if (result.changes > 0) enqueued += 1
    }
    if (enqueued > 0) {
      this.emit("wake.pending", { channelID: channel.id, messageID: message.id, count: enqueued })
    }
    return enqueued
  }

  // ---------------------------------------------------------------------------
  // Channel creation
  // ---------------------------------------------------------------------------

  private validateInitialMembers(raw: unknown, creator: Principal): AgentRow[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) throw badRequest("invalid_request", "members must be an array of aliases")
    const seen = new Set<string>()
    if (creator.kind === "agent") seen.add(creator.agent.alias_lower)
    const result: AgentRow[] = []
    for (const value of raw) {
      const alias = this.validateAlias(value)
      const lower = alias.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      const row = this.getAgentByAlias(lower)
      if (!row) throw notFound("agent_not_found", `Agent "${alias}" is not registered`)
      result.push(row)
    }
    if (seen.size > MAX_CHANNEL_MEMBERS) {
      throw badRequest("too_many_members", `A channel can have at most ${MAX_CHANNEL_MEMBERS} members`)
    }
    return result
  }

  private createChannel(creator: Principal, input: Record<string, unknown>): ChannelSummary {
    const now = this.now()
    const name = this.validateChannelName(input.name)
    const topic = this.validateTopic(input.topic)
    const extraMembers = this.validateInitialMembers(input.members, creator)
    const channelID = this.generateChannelId(name)

    const tx = this.db.transaction(() => {
      const createdBy = creator.kind === "agent" ? creator.agent.alias : HUMAN_NAME
      this.db
        .query("INSERT INTO channels (id, name, topic, created_by, created_at, last_seq) VALUES (?, ?, ?, ?, ?, 0)")
        .run(channelID, name, topic, createdBy, now)

      const insertMember = (aliasLower: string, alias: string) => {
        this.db
          .query(
            "INSERT INTO members (channel_id, alias_lower, alias, joined_at, last_read_seq) VALUES (?, ?, ?, ?, 0)",
          )
          .run(channelID, aliasLower, alias, now)
      }
      if (creator.kind === "agent") insertMember(creator.agent.alias_lower, creator.agent.alias)
      for (const member of extraMembers) insertMember(member.alias_lower, member.alias)

      const createdMessage = this.appendSystemMessage(
        channelID,
        1,
        creator.kind === "agent" ? `Channel created by ${creator.agent.alias}` : `Channel created by ${HUMAN_NAME}`,
        now,
      )
      this.db.query("UPDATE channels SET last_seq = ? WHERE id = ?").run(1, channelID)
      const initialCursor = Math.max(0, 1 - RECENT_CONTEXT_MESSAGES)

      if (creator.kind === "agent") {
        this.db
          .query("UPDATE members SET last_read_seq = ? WHERE channel_id = ? AND alias_lower = ?")
          .run(1, channelID, creator.agent.alias_lower)
      } else {
        this.db
          .query(
            "INSERT INTO human_reads (channel_id, last_read_seq) VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET last_read_seq = excluded.last_read_seq",
          )
          .run(channelID, 1)
      }
      for (const member of extraMembers) {
        this.db
          .query("UPDATE members SET last_read_seq = ? WHERE channel_id = ? AND alias_lower = ?")
          .run(initialCursor, channelID, member.alias_lower)
      }
      return createdMessage
    })
    const createdMessage = tx()

    const channel = this.getChannel(channelID)!
    this.emit("channel.created", { channelID })
    if (extraMembers.length > 0) {
      for (const member of extraMembers) {
        this.notifyAgentWaiters(
          member.alias_lower,
          (w) => w.scope === null,
          {
            type: "member_added",
            channel: { id: channel.id, name: channel.name },
            text: `You were added to channel "${channel.name}"`,
          },
        )
      }
      this.notifyChannelWaiters(channelID)
    }
    this.enqueueWakes(createdMessage, {
      excludeAliasLower: creator.kind === "agent" ? creator.agent.alias_lower : undefined,
    })
    return this.getSummary(channel, creator, this.now())
  }

  createChannelAsAgent(sessionID: unknown, input: Record<string, unknown>): ChannelSummary {
    const agent = this.requireAgent(sessionID)
    const summary = this.createChannel({ kind: "agent", agent }, input)
    this.touchAgent(agent.alias_lower, this.now())
    return summary
  }

  createChannelAsHuman(input: Record<string, unknown>): ChannelSummary {
    return this.createChannel({ kind: "human" }, input)
  }

  // ---------------------------------------------------------------------------
  // Channel listings & history
  // ---------------------------------------------------------------------------

  listChannelsAsAgent(sessionID: unknown): ChannelSummary[] {
    const agent = this.requireAgent(sessionID)
    const now = this.now()
    const summaries = this.listSummaries({ kind: "agent", agent }, now)
    this.touchAgent(agent.alias_lower, now)
    return summaries
  }

  listChannelsAsHuman(): ChannelSummary[] {
    return this.listSummaries({ kind: "human" }, this.now())
  }

  private history(principal: Principal, channel: ChannelRow, query: HistoryQuery): ChannelDetail {
    let limit = DEFAULT_HISTORY_LIMIT
    if (query.limit !== undefined) {
      if (!Number.isFinite(query.limit)) throw badRequest("invalid_request", "limit must be a number")
      limit = Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.floor(query.limit)))
    }
    if (query.afterSeq !== undefined && !Number.isFinite(query.afterSeq)) {
      throw badRequest("invalid_request", "afterSeq must be a number")
    }
    if (query.beforeSeq !== undefined && !Number.isFinite(query.beforeSeq)) {
      throw badRequest("invalid_request", "beforeSeq must be a number")
    }

    const conditions: string[] = ["channel_id = ?"]
    const params: Array<string | number> = [channel.id]
    if (query.afterSeq !== undefined) {
      conditions.push("seq > ?")
      params.push(query.afterSeq)
    }
    if (query.beforeSeq !== undefined) {
      conditions.push("seq < ?")
      params.push(query.beforeSeq)
    }
    const rows = this.db
      .query(`SELECT * FROM messages WHERE ${conditions.join(" AND ")} ORDER BY seq DESC LIMIT ?`)
      .all(...params, limit) as MessageRow[]
    rows.reverse()
    const messages = rows.map(rowToMessage)

    let hasMore = false
    if (rows.length > 0) {
      const oldest = rows[0]!.seq
      const olderConditions = ["channel_id = ?", "seq < ?"]
      const olderParams: Array<string | number> = [channel.id, oldest]
      if (query.afterSeq !== undefined) {
        olderConditions.push("seq > ?")
        olderParams.push(query.afterSeq)
      }
      const older = this.db
        .query(`SELECT 1 AS x FROM messages WHERE ${olderConditions.join(" AND ")} LIMIT 1`)
        .get(...olderParams) as { x: number } | null
      hasMore = older !== null
    }
    const fresh = this.getChannel(channel.id)!
    return {
      channel: this.getSummary(fresh, principal, this.now()),
      messages,
      hasMore,
    }
  }

  historyAsAgent(sessionID: unknown, channelRef: string, query: HistoryQuery): ChannelDetail {
    const agent = this.requireAgent(sessionID)
    const channel = this.resolveChannelForAgent(agent, channelRef)
    const detail = this.history({ kind: "agent", agent }, channel, query)
    this.touchAgent(agent.alias_lower, this.now())
    return detail
  }

  historyAsHuman(channelRef: string, query: HistoryQuery): ChannelDetail {
    const channel = this.resolveChannelRef(channelRef, { kind: "human" })
    return this.history({ kind: "human" }, channel, query)
  }

  // ---------------------------------------------------------------------------
  // Sending messages
  // ---------------------------------------------------------------------------

  private parseSendInput(input: Record<string, unknown>): { text: string; kind: MessageKind; replyTo?: string } {
    if (typeof input.text !== "string") throw badRequest("invalid_message", "Message text must be a string")
    const text = input.text.trim()
    if (text.length === 0) throw badRequest("invalid_message", "Message text must not be empty")
    if (text.length > MAX_MESSAGE_LENGTH) {
      throw badRequest("invalid_message", `Message text must be at most ${MAX_MESSAGE_LENGTH} characters`)
    }
    let kind: MessageKind = "message"
    if (input.kind !== undefined && input.kind !== null) {
      if (typeof input.kind !== "string" || !VALID_MESSAGE_KINDS.includes(input.kind as MessageKind)) {
        throw badRequest("invalid_kind", `Message kind must be one of: ${VALID_MESSAGE_KINDS.join(", ")}`)
      }
      kind = input.kind as MessageKind
    }
    let replyTo: string | undefined
    if (input.replyTo !== undefined && input.replyTo !== null) {
      if (typeof input.replyTo !== "string" || input.replyTo.trim().length === 0) {
        throw badRequest("invalid_reply_to", "replyTo must be a message id")
      }
      replyTo = input.replyTo
    }
    return { text, kind, ...(replyTo !== undefined ? { replyTo } : {}) }
  }

  private sendMessage(principal: Principal, channel: ChannelRow, input: Record<string, unknown>): Message {
    const parsed = this.parseSendInput(input)
    const now = this.now()

    if (parsed.replyTo !== undefined) {
      const target = this.db
        .query("SELECT id FROM messages WHERE id = ? AND channel_id = ?")
        .get(parsed.replyTo, channel.id) as { id: string } | null
      if (!target) {
        throw badRequest("invalid_reply_to", "replyTo does not reference a message in this channel")
      }
    }

    const tx = this.db.transaction((): Message => {
      const fresh = this.getChannel(channel.id)
      if (!fresh) throw notFound("not_found", "Channel not found")
      const seq = fresh.last_seq + 1
      this.db.query("UPDATE channels SET last_seq = ? WHERE id = ?").run(seq, channel.id)
      const from: MessageSender =
        principal.kind === "agent"
          ? { kind: "agent", alias: principal.agent.alias, name: principal.agent.alias }
          : { kind: "human", name: HUMAN_NAME }
      const message = this.insertMessageRow({
        channelID: channel.id,
        seq,
        from,
        kind: parsed.kind,
        text: parsed.text,
        createdAt: now,
        ...(parsed.replyTo !== undefined ? { replyTo: parsed.replyTo } : {}),
      })
      if (principal.kind === "agent") {
        this.db
          .query(
            "UPDATE members SET last_read_seq = MAX(last_read_seq, ?) WHERE channel_id = ? AND alias_lower = ?",
          )
          .run(seq, channel.id, principal.agent.alias_lower)
        this.clearWakesForRead(principal.agent.alias_lower, channel.id, seq)
      } else {
        this.db
          .query(
            "INSERT INTO human_reads (channel_id, last_read_seq) VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq)",
          )
          .run(channel.id, seq)
      }
      return message
    })
    const message = tx()
    this.emit("message.created", { channelID: channel.id, message })
    this.notifyChannelWaiters(channel.id)
    this.enqueueWakes(message)
    return message
  }

  sendAsAgent(sessionID: unknown, channelRef: string, input: Record<string, unknown>): Message {
    const agent = this.requireAgent(sessionID)
    const channel = this.resolveChannelForAgent(agent, channelRef)
    const message = this.sendMessage({ kind: "agent", agent }, channel, input)
    this.touchAgent(agent.alias_lower, this.now())
    return message
  }

  sendAsHuman(channelRef: string, input: Record<string, unknown>): Message {
    const channel = this.resolveChannelRef(channelRef, { kind: "human" })
    return this.sendMessage({ kind: "human" }, channel, input)
  }

  // ---------------------------------------------------------------------------
  // Membership mutations
  // ---------------------------------------------------------------------------

  private notifyChannelWaiters(channelID: string): void {
    const rows = this.db.query("SELECT alias_lower FROM members WHERE channel_id = ?").all(channelID) as Array<{
      alias_lower: string
    }>
    const memberSet = new Set(rows.map((row) => row.alias_lower))
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.done) continue
      const matches = waiter.scope === null ? memberSet.has(waiter.aliasLower) : waiter.scope.has(channelID)
      if (matches) this.scheduleWaiter(waiter)
    }
  }

  private notifyAgentWaiters(aliasLower: string, predicate: (waiter: Waiter) => boolean, notice: WaitNotice): void {
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.done || waiter.aliasLower !== aliasLower) continue
      if (!predicate(waiter)) continue
      waiter.notices.push({ ...notice, channel: { ...notice.channel } })
      this.scheduleWaiter(waiter)
    }
  }

  private addMember(actor: Principal, channel: ChannelRow, aliasRaw: unknown): MemberMutationResult {
    const alias = this.validateAlias(aliasRaw)
    const aliasLower = alias.toLowerCase()
    const now = this.now()
    const target = this.getAgentByAlias(aliasLower)
    if (!target) throw notFound("agent_not_found", `Agent "${alias}" is not registered`)
    const existing = this.db
      .query("SELECT 1 AS x FROM members WHERE channel_id = ? AND alias_lower = ?")
      .get(channel.id, aliasLower)
    if (existing) throw conflict("already_member", `Agent "${target.alias}" is already a member of this channel`)
    const countRow = this.db
      .query("SELECT COUNT(*) AS count FROM members WHERE channel_id = ?")
      .get(channel.id) as { count: number } | null
    if ((countRow?.count ?? 0) >= MAX_CHANNEL_MEMBERS) {
      throw badRequest("too_many_members", `A channel can have at most ${MAX_CHANNEL_MEMBERS} members`)
    }

    const tx = this.db.transaction((): Message => {
      const fresh = this.getChannel(channel.id)
      if (!fresh) throw notFound("not_found", "Channel not found")
      const maxSeq = fresh.last_seq
      const joinCursor = Math.max(0, maxSeq - RECENT_CONTEXT_MESSAGES)
      this.db
        .query("INSERT INTO members (channel_id, alias_lower, alias, joined_at, last_read_seq) VALUES (?, ?, ?, ?, ?)")
        .run(channel.id, aliasLower, target.alias, now, joinCursor)
      const seq = maxSeq + 1
      this.db.query("UPDATE channels SET last_seq = ? WHERE id = ?").run(seq, channel.id)
      const actorName = actor.kind === "agent" ? actor.agent.alias : HUMAN_NAME
      return this.appendSystemMessage(channel.id, seq, `${actorName} added ${target.alias}`, now)
    })
    const systemMessage = tx()

    this.emit("message.created", { channelID: channel.id, message: systemMessage })
    this.emit("channel.updated", { channelID: channel.id })
    this.notifyAgentWaiters(aliasLower, (w) => w.scope === null, {
      type: "member_added",
      channel: { id: channel.id, name: channel.name },
      text: `You were added to channel "${channel.name}"`,
    })
    this.notifyChannelWaiters(channel.id)
    this.enqueueWakes(systemMessage, {
      excludeAliasLower: actor.kind === "agent" ? actor.agent.alias_lower : undefined,
    })

    const fresh = this.getChannel(channel.id)!
    const principal: Principal = actor.kind === "agent" ? { kind: "agent", agent: actor.agent } : { kind: "human" }
    return { channel: this.getSummary(fresh, principal, this.now()), added: target.alias }
  }

  addMemberAsAgent(sessionID: unknown, channelRef: string, input: Record<string, unknown>): MemberMutationResult {
    const agent = this.requireAgent(sessionID)
    const channel = this.resolveChannelForAgent(agent, channelRef)
    const result = this.addMember({ kind: "agent", agent }, channel, input.alias)
    this.touchAgent(agent.alias_lower, this.now())
    return result
  }

  addMemberAsHuman(channelRef: string, input: Record<string, unknown>): MemberMutationResult {
    const channel = this.resolveChannelRef(channelRef, { kind: "human" })
    return this.addMember({ kind: "human" }, channel, input.alias)
  }

  private removeMember(
    channel: ChannelRow,
    aliasLower: string,
    aliasDisplay: string,
    actorName: string,
    now: number,
  ): Message {
    const tx = this.db.transaction((): Message => {
      this.db.query("DELETE FROM members WHERE channel_id = ? AND alias_lower = ?").run(channel.id, aliasLower)
      this.db.query("DELETE FROM wakes WHERE channel_id = ? AND alias_lower = ?").run(channel.id, aliasLower)
      const fresh = this.getChannel(channel.id)
      if (!fresh) throw notFound("not_found", "Channel not found")
      const seq = fresh.last_seq + 1
      this.db.query("UPDATE channels SET last_seq = ? WHERE id = ?").run(seq, channel.id)
      return this.appendSystemMessage(channel.id, seq, `${actorName} removed ${aliasDisplay}`, now)
    })
    const systemMessage = tx()
    this.emit("message.created", { channelID: channel.id, message: systemMessage })
    this.emit("channel.updated", { channelID: channel.id })
    this.notifyAgentWaiters(
      aliasLower,
      (w) => w.scope === null || w.scope.has(channel.id),
      {
        type: "removed_from_channel",
        channel: { id: channel.id, name: channel.name },
        text: `You were removed from channel "${channel.name}"`,
      },
    )
    this.notifyChannelWaiters(channel.id)
    this.enqueueWakes(systemMessage)
    return systemMessage
  }

  leaveChannel(sessionID: unknown, channelRef: string): LeaveChannelResult {
    const agent = this.requireAgent(sessionID)
    const channel = this.resolveChannelForAgent(agent, channelRef)
    const now = this.now()
    const membership = this.db
      .query(
        "SELECT m.alias AS member_alias, a.alias AS agent_alias FROM members m LEFT JOIN agents a ON a.alias_lower = m.alias_lower WHERE m.channel_id = ? AND m.alias_lower = ?",
      )
      .get(channel.id, agent.alias_lower) as { member_alias: string; agent_alias: string | null } | null
    if (!membership) throw notFound("not_found", `Channel "${channelRef}" not found`)

    const tx = this.db.transaction((): Message => {
      this.db.query("DELETE FROM members WHERE channel_id = ? AND alias_lower = ?").run(channel.id, agent.alias_lower)
      this.db.query("DELETE FROM wakes WHERE channel_id = ? AND alias_lower = ?").run(channel.id, agent.alias_lower)
      const fresh = this.getChannel(channel.id)
      if (!fresh) throw notFound("not_found", "Channel not found")
      const seq = fresh.last_seq + 1
      this.db.query("UPDATE channels SET last_seq = ? WHERE id = ?").run(seq, channel.id)
      return this.appendSystemMessage(channel.id, seq, `${agent.alias} left the channel`, now)
    })
    const systemMessage = tx()
    this.emit("message.created", { channelID: channel.id, message: systemMessage })
    this.emit("channel.updated", { channelID: channel.id })
    this.notifyAgentWaiters(
      agent.alias_lower,
      (w) => w.scope === null || w.scope.has(channel.id),
      {
        type: "removed_from_channel",
        channel: { id: channel.id, name: channel.name },
        text: `You were removed from channel "${channel.name}"`,
      },
    )
    this.notifyChannelWaiters(channel.id)
    this.enqueueWakes(systemMessage)
    this.touchAgent(agent.alias_lower, now)
    return { channelID: channel.id, name: channel.name, left: true }
  }

  removeMemberAsHuman(channelRef: string, aliasRaw: unknown): MemberMutationResult {
    const channel = this.resolveChannelRef(channelRef, { kind: "human" })
    if (typeof aliasRaw !== "string" || aliasRaw.trim().length === 0) {
      throw badRequest("invalid_alias", "alias must be a string")
    }
    const aliasLower = aliasRaw.trim().toLowerCase()
    const membership = this.db
      .query(
        "SELECT m.alias AS member_alias, a.alias AS agent_alias FROM members m LEFT JOIN agents a ON a.alias_lower = m.alias_lower WHERE m.channel_id = ? AND m.alias_lower = ?",
      )
      .get(channel.id, aliasLower) as { member_alias: string; agent_alias: string | null } | null
    if (!membership) throw notFound("not_found", `Agent "${aliasRaw}" is not a member of this channel`)
    const displayAlias = membership.agent_alias ?? membership.member_alias
    const now = this.now()
    this.removeMember(channel, aliasLower, displayAlias, HUMAN_NAME, now)
    const fresh = this.getChannel(channel.id)!
    return { channel: this.getSummary(fresh, { kind: "human" }, this.now()), removed: displayAlias }
  }

  deleteChannelAsHuman(channelRef: string): DeleteChannelResult {
    const channel = this.resolveChannelRef(channelRef, { kind: "human" })
    const memberRows = this.db.query("SELECT alias_lower FROM members WHERE channel_id = ?").all(channel.id) as Array<{
      alias_lower: string
    }>
    const memberSet = new Set(memberRows.map((row) => row.alias_lower))
    this.db.transaction(() => {
      this.db.query("DELETE FROM wakes WHERE channel_id = ?").run(channel.id)
      this.db.query("DELETE FROM human_reads WHERE channel_id = ?").run(channel.id)
      this.db.query("DELETE FROM members WHERE channel_id = ?").run(channel.id)
      this.db.query("DELETE FROM messages WHERE channel_id = ?").run(channel.id)
      this.db.query("DELETE FROM channels WHERE id = ?").run(channel.id)
    })()

    this.emit("channel.deleted", { channelID: channel.id })
    const noticeBase = {
      type: "channel_deleted" as const,
      channel: { id: channel.id, name: channel.name },
      text: `Channel "${channel.name}" was deleted`,
    }
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.done) continue
      const inScope = waiter.scope === null ? memberSet.has(waiter.aliasLower) : waiter.scope.has(channel.id)
      if (!inScope) continue
      waiter.notices.push({ ...noticeBase, channel: { ...noticeBase.channel } })
      this.scheduleWaiter(waiter)
    }
    return { channelID: channel.id, deleted: true }
  }

  markReadAsHuman(channelRef: string, input: Record<string, unknown>): MarkReadResult {
    const channel = this.resolveChannelRef(channelRef, { kind: "human" })
    if (typeof input.seq !== "number" || !Number.isFinite(input.seq)) {
      throw badRequest("invalid_request", "seq must be a number")
    }
    const fresh = this.getChannel(channel.id)!
    const seq = Math.min(fresh.last_seq, Math.max(0, Math.trunc(input.seq)))
    this.db
      .query(
        "INSERT INTO human_reads (channel_id, last_read_seq) VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET last_read_seq = excluded.last_read_seq",
      )
      .run(channel.id, seq)
    return { channelID: channel.id, lastReadSeq: seq }
  }

  // ---------------------------------------------------------------------------
  // Long-poll wait
  // ---------------------------------------------------------------------------

  private collectUnreadFor(aliasLower: string, scope: Set<string> | null): CollectedUnread {
    type Row = MessageRow & { channel_name: string }
    let rows: Row[]
    if (scope === null) {
      rows = this.db
        .query(
          `SELECT m.*, c.name AS channel_name FROM messages m
           JOIN channels c ON c.id = m.channel_id
           JOIN members mem ON mem.channel_id = c.id AND mem.alias_lower = ?
           WHERE m.seq > mem.last_read_seq
           ORDER BY c.id ASC, m.seq ASC`,
        )
        .all(aliasLower) as Row[]
    } else if (scope.size === 0) {
      rows = []
    } else {
      const ids = [...scope]
      const placeholders = ids.map(() => "?").join(", ")
      rows = this.db
        .query(
          `SELECT m.*, c.name AS channel_name FROM messages m
           JOIN channels c ON c.id = m.channel_id
           JOIN members mem ON mem.channel_id = c.id AND mem.alias_lower = ?
           WHERE m.seq > mem.last_read_seq AND c.id IN (${placeholders})
           ORDER BY c.id ASC, m.seq ASC`,
        )
        .all(aliasLower, ...ids) as Row[]
    }
    const messages: WaitMessage[] = []
    const maxSeqByChannel = new Map<string, number>()
    for (const row of rows) {
      messages.push({
        channel: { id: row.channel_id, name: row.channel_name },
        message: rowToMessage(row),
      })
      const current = maxSeqByChannel.get(row.channel_id)
      if (current === undefined || row.seq > current) maxSeqByChannel.set(row.channel_id, row.seq)
    }
    return { messages, maxSeqByChannel }
  }

  private advanceAgentCursors(aliasLower: string, maxSeqByChannel: Map<string, number>): void {
    const advanced: Array<{ channelID: string; lastReadSeq: number }> = []
    this.db.transaction(() => {
      for (const [channelID, seq] of maxSeqByChannel) {
        const result = this.db
          .query(
            "UPDATE members SET last_read_seq = MAX(last_read_seq, ?) WHERE channel_id = ? AND alias_lower = ?",
          )
          .run(seq, channelID, aliasLower)
        this.clearWakesForRead(aliasLower, channelID, seq)
        if (result.changes > 0) advanced.push({ channelID, lastReadSeq: seq })
      }
    })()
    for (const item of advanced) {
      this.emit("channel.read", { ...item, aliasLower })
    }
  }

  private finishWaiter(waiter: Waiter, result: WaitResult, options: { touch?: boolean } = {}): void {
    if (waiter.done) return
    waiter.done = true
    clearTimeout(waiter.timer)
    waiter.abortCleanup?.()
    this.waiters.delete(waiter.id)
    const now = this.now()
    if (options.touch !== false) this.touchAgent(waiter.aliasLower, now)
    this.emitPresenceIfChanged(waiter.aliasLower, true, now)
    waiter.deferred.resolve(result)
  }

  private processWaiter(waiter: Waiter): void {
    if (waiter.done) return
    const collected = this.collectUnreadFor(waiter.aliasLower, waiter.scope)
    if (collected.messages.length > 0 || waiter.notices.length > 0) {
      if (collected.messages.length > 0) this.advanceAgentCursors(waiter.aliasLower, collected.maxSeqByChannel)
      const notices = waiter.notices.splice(0)
      this.finishWaiter(waiter, { messages: collected.messages, notices, timedOut: false })
      return
    }
    if (waiter.expired) {
      this.finishWaiter(waiter, { messages: [], notices: [], timedOut: true })
    }
  }

  private scheduleWaiter(waiter: Waiter): void {
    if (waiter.done) return
    void this.runExclusive(waiter.aliasLower, () => {
      this.processWaiter(waiter)
    }).catch((error) => {
      console.error("[agent-channels] waiter processing failed:", error)
    })
  }

  private cancelWaiter(waiter: Waiter): Promise<void> {
    return this.runExclusive(waiter.aliasLower, () => {
      if (waiter.done) return
      // An aborted wait is not a successful request, so do not refresh lastSeen here.
      this.finishWaiter(waiter, { messages: [], notices: [], timedOut: true }, { touch: false })
    })
  }

  async wait(sessionIDRaw: unknown, input: Record<string, unknown>, signal?: AbortSignal): Promise<WaitResult> {
    const agent = this.requireAgent(sessionIDRaw)
    const now = this.now()
    this.touchAgent(agent.alias_lower, now)

    let timeoutMs = this.config.defaultWaitMs
    if (input.timeoutMs !== undefined && input.timeoutMs !== null) {
      if (typeof input.timeoutMs !== "number" || !Number.isFinite(input.timeoutMs)) {
        throw badRequest("invalid_request", "timeoutMs must be a number")
      }
      timeoutMs = Math.min(this.config.maxWaitMs, Math.max(this.config.minWaitMs, Math.floor(input.timeoutMs)))
    }

    let scope: Set<string> | null = null
    if (input.channels !== undefined && input.channels !== null) {
      if (!Array.isArray(input.channels)) {
        throw badRequest("invalid_request", "channels must be an array of channel references")
      }
      scope = new Set<string>()
      for (const ref of input.channels) {
        if (typeof ref !== "string") {
          throw badRequest("invalid_request", "channels must be an array of channel references")
        }
        const channel = this.resolveChannelForAgent(agent, ref)
        scope.add(channel.id)
      }
    }

    if (signal?.aborted) return { messages: [], notices: [], timedOut: true }

    type Outcome = { kind: "result"; result: WaitResult } | { kind: "waiter"; waiter: Waiter }
    const outcome = await this.runExclusive<Outcome>(agent.alias_lower, () => {
      // Refresh the agent row inside the lock: membership/alias could only change via DB reads.
      const collected = this.collectUnreadFor(agent.alias_lower, scope)
      if (collected.messages.length > 0) {
        this.advanceAgentCursors(agent.alias_lower, collected.maxSeqByChannel)
        const at = this.now()
        this.touchAgent(agent.alias_lower, at)
        return { kind: "result", result: { messages: collected.messages, notices: [], timedOut: false } }
      }

      const waiter: Waiter = {
        id: `wait_${randomUUID()}`,
        aliasLower: agent.alias_lower,
        scope,
        notices: [],
        done: false,
        expired: false,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        deferred: makeDeferred<WaitResult>(),
      }
      const wasListening = this.isListening(agent.alias_lower)
      this.waiters.set(waiter.id, waiter)
      waiter.timer = setTimeout(() => {
        waiter.expired = true
        this.scheduleWaiter(waiter)
      }, timeoutMs)
      if (signal) {
        const onAbort = () => {
          void this.cancelWaiter(waiter)
        }
        signal.addEventListener("abort", onAbort, { once: true })
        waiter.abortCleanup = () => signal.removeEventListener("abort", onAbort)
        if (signal.aborted) {
          void this.cancelWaiter(waiter)
        }
      }
      const at = this.now()
      this.touchAgent(agent.alias_lower, at)
      this.emitPresenceIfChanged(agent.alias_lower, wasListening, at)
      return { kind: "waiter", waiter }
    })

    if (outcome.kind === "result") return outcome.result
    return outcome.waiter.deferred.promise
  }

  // ---------------------------------------------------------------------------
  // Shutdown
  // ---------------------------------------------------------------------------

  shutdown(): void {
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.done) continue
      waiter.done = true
      clearTimeout(waiter.timer)
      waiter.abortCleanup?.()
      this.waiters.delete(waiter.id)
      waiter.deferred.resolve({ messages: [], notices: [], timedOut: true })
    }
    this.waiters.clear()
    this.listeners.clear()
  }
}
