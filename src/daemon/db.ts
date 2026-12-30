import { Database } from "bun:sqlite"

export interface AgentRow {
  alias_lower: string
  alias: string
  session_id: string
  created_at: number
  last_seen: number
}

export interface ChannelRow {
  id: string
  name: string
  topic: string
  created_by: string
  created_at: number
  last_seq: number
}

export interface MessageRow {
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

export interface MemberRow {
  id: number
  channel_id: string
  alias_lower: string
  alias: string
  joined_at: number
  last_read_seq: number
}

export interface MemberWithAgentRow {
  id: number
  channel_id: string
  alias_lower: string
  alias: string
  joined_at: number
  last_read_seq: number
  agent_alias: string | null
  agent_last_seen: number | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  alias_lower TEXT PRIMARY KEY,
  alias TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  from_kind TEXT NOT NULL,
  from_alias TEXT,
  from_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  reply_to TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(channel_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel_id, seq);

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  alias_lower TEXT NOT NULL,
  alias TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  UNIQUE(channel_id, alias_lower)
);

CREATE INDEX IF NOT EXISTS idx_members_alias_lower ON members(alias_lower);

CREATE TABLE IF NOT EXISTS human_reads (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  last_read_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS wakes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  alias_lower TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  claim_token TEXT,
  UNIQUE(message_id, alias_lower)
);

CREATE INDEX IF NOT EXISTS idx_wakes_alias ON wakes(alias_lower);
CREATE INDEX IF NOT EXISTS idx_wakes_message ON wakes(message_id);
`

export function openDatabase(filePath: string): Database {
  const db = new Database(filePath, { create: true })
  db.exec("PRAGMA journal_mode = WAL;")
  db.exec("PRAGMA foreign_keys = ON;")
  db.exec("PRAGMA busy_timeout = 5000;")
  db.exec("PRAGMA synchronous = NORMAL;")
  db.exec(SCHEMA)
  return db
}
