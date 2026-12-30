export const HUMAN_NAME = "human"
export const SYSTEM_NAME = "system"

export const DEFAULT_WAIT_TIMEOUT_MS = 90_000
export const MIN_WAIT_TIMEOUT_MS = 10_000
export const MAX_WAIT_TIMEOUT_MS = 120_000
export const MAX_MESSAGE_LENGTH = 16_000
export const MAX_CHANNEL_NAME_LENGTH = 80
export const MAX_TOPIC_LENGTH = 280
export const MAX_CHANNEL_MEMBERS = 32
export const RECENT_CONTEXT_MESSAGES = 20
export const ALIAS_TTL_MS = 10 * 60_000
export const WAKE_CLAIM_TIMEOUT_MS = 60_000
export const DEFAULT_HISTORY_LIMIT = 50
export const MAX_HISTORY_LIMIT = 200

export const PROTOCOL_VERSION = 1

export type MessageKind = "message" | "request" | "reply" | "status"
export type StoredMessageKind = MessageKind | "system"
export type SenderKind = "agent" | "human" | "system"

export interface MessageSender {
  kind: SenderKind
  /** Present for agent senders only. */
  alias?: string
  /** Display name: alias, "human", or "system". */
  name: string
}

export interface Message {
  id: string
  channelID: string
  seq: number
  from: MessageSender
  kind: StoredMessageKind
  text: string
  replyTo?: string
  createdAt: number
}

export interface AgentInfo {
  alias: string
  createdAt: number
  lastSeen: number
  /** Registered recently enough to own the alias. */
  active: boolean
  /** Currently blocked inside channel_wait. */
  listening: boolean
}

export interface MemberInfo {
  alias: string
  joinedAt: number
  lastReadSeq: number
  active: boolean
  listening: boolean
}

export interface ChannelSummary {
  id: string
  name: string
  topic: string
  createdBy: string
  createdAt: number
  members: MemberInfo[]
  lastSeq: number
  /** Unread count for the requesting principal (agent or human). */
  unread: number
  lastMessage?: Message
}

export interface ChannelDetail {
  channel: ChannelSummary
  messages: Message[]
  hasMore: boolean
}

export interface WaitMessage {
  channel: { id: string; name: string }
  message: Message
}

export type WaitNoticeType = "channel_deleted" | "removed_from_channel" | "member_added"

export interface WaitNotice {
  type: WaitNoticeType
  channel: { id: string; name: string }
  text: string
}

export interface WaitResult {
  messages: WaitMessage[]
  notices: WaitNotice[]
  timedOut: boolean
}

export interface HealthInfo {
  ok: true
  version: string
  pid: number
  startedAt: number
}

export interface DaemonInfo {
  url: string
  port: number
  token: string
  pid: number
  startedAt: number
  version: string
}

export interface ApiErrorBody {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

export interface ApiError extends Error {
  code: string
  status: number
  details?: unknown
}

export type DaemonEventType =
  | "message.created"
  | "channel.created"
  | "channel.updated"
  | "channel.deleted"
  | "channel.read"
  | "wake.pending"
  | "agent.updated"
  | "presence.updated"

export interface DaemonEvent {
  type: DaemonEventType
  data: unknown
}

export interface SendMessageInput {
  text: string
  kind?: MessageKind
  replyTo?: string
}

export interface HistoryOptions {
  beforeSeq?: number
  afterSeq?: number
  limit?: number
}

export interface WaitOptions {
  channels?: string[]
  timeoutMs?: number
}

export interface AgentListResult {
  agents: AgentInfo[]
}

export type WakeDelivery = "steer" | "queue"

export interface WakeInfo {
  id: number
  messageID: string
  channelID: string
  channelName: string
  alias: string
  sessionID: string
  message: Message
  createdAt: number
}

export interface WakeListResult {
  wakes: WakeInfo[]
}

export type WakeClaimResult =
  | {
      claimed: true
      claimToken: string
      wake: WakeInfo
    }
  | {
      claimed: false
    }

export interface WakeAckResult {
  acked: boolean
}

export interface WakeReleaseResult {
  released: boolean
}

export interface ChannelListResult {
  channels: ChannelSummary[]
}

export interface MemberMutationResult {
  channel: ChannelSummary
  added?: string
  removed?: string
}

export interface LeaveChannelResult {
  channelID: string
  name: string
  left: true
}

export interface DeleteChannelResult {
  channelID: string
  deleted: true
}

export interface MarkReadResult {
  channelID: string
  lastReadSeq: number
}
