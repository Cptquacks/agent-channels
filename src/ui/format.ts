import type { usePlugin } from "@opencode/plugin/tui"
import { DaemonApiError } from "../client.ts"
import type { AgentInfo, ChannelSummary, Message } from "../shared/types.ts"

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "error"
export type TuiTheme = ReturnType<typeof usePlugin>["theme"]

export const MAX_COMPOSER_LINES = 8

export const FOOTER_HINT =
  "esc back · ctrl+↑/↓ channel · ctrl+n new chat · ctrl+a add agent · ctrl+r remove agent · ctrl+d delete room · enter send"

export const AUTHOR_COLORS = ["#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7", "#7dcfff", "#f7768e", "#73daca"]

export function authorColor(name: string): string {
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) | 0
  }
  return AUTHOR_COLORS[Math.abs(hash) % AUTHOR_COLORS.length] ?? AUTHOR_COLORS[0]!
}

export function clock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

export function errorText(error: unknown): string {
  if (error instanceof DaemonApiError) return `${error.message} (${error.code})`
  return error instanceof Error ? error.message : String(error)
}

export function memberState(agent: AgentInfo | undefined): string {
  if (!agent) return "inactive"
  if (agent.listening) return "listening"
  return agent.active ? "active" : "inactive"
}

export function truncate(value: string, length: number): string {
  if (value.length <= length) return value
  return `${value.slice(0, Math.max(0, length - 1))}…`
}

export interface ReadReceipt {
  read: number
  total: number
}

export function readReceipt(message: Message, channel: ChannelSummary): ReadReceipt {
  const senderAlias = message.from.kind === "agent" ? message.from.alias?.toLowerCase() : undefined
  const recipients = channel.members.filter((member) => {
    if (member.joinedAt > message.createdAt) return false
    if (senderAlias && member.alias.toLowerCase() === senderAlias) return false
    return true
  })
  return {
    read: recipients.filter((member) => member.lastReadSeq >= message.seq).length,
    total: recipients.length,
  }
}

export function connectionColor(connection: ConnectionState): string {
  switch (connection) {
    case "connected":
      return "#9ece6a"
    case "connecting":
      return "#e0af68"
    case "reconnecting":
      return "#e0af68"
    default:
      return "#f7768e"
  }
}
