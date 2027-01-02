import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, MIN_WAIT_TIMEOUT_MS } from "../shared/types.ts"
import type { DaemonInfo } from "../shared/types.ts"
import { APP_VERSION } from "../shared/version.ts"
import { openDatabase } from "./db.ts"
import { startHttpServer } from "./http.ts"
import type { RunningHttpServer } from "./http.ts"
import { ChannelService } from "./service.ts"

export interface StartDaemonOptions {
  home?: string
  minWaitMs?: number
  maxWaitMs?: number
  defaultWaitMs?: number
  idleHeartbeatMs?: number
  /** Internal hook invoked after an owned daemon starts, used to observe waiters in tests. */
  onService?: (service: ChannelService) => void
}

export interface DaemonHandle {
  info: DaemonInfo
  stop(): Promise<void>
  /** False when an already-running healthy daemon was adopted instead of started. */
  owned: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function resolveHome(home?: string): string {
  return home || process.env.AGENT_CHANNELS_HOME || join(homedir(), ".local", "share", "agent-channels")
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "EPERM"
  }
}

interface LockHandle {
  release(): void
}

async function acquireStartupLock(lockPath: string): Promise<LockHandle> {
  const token = randomBytes(8).toString("hex")
  const deadline = Date.now() + 10_000
  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        release() {
          if (released) return
          released = true
          try {
            const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string }
            if (parsed.token === token) unlinkSync(lockPath)
          } catch {
            // lock already gone or replaced
          }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let stale = false
      try {
        const raw = readFileSync(lockPath, "utf8")
        const parsed = JSON.parse(raw) as { pid?: number; startedAt?: number }
        const pid = typeof parsed.pid === "number" ? parsed.pid : -1
        const startedAt = typeof parsed.startedAt === "number" ? parsed.startedAt : 0
        if (pid <= 0 || !isProcessAlive(pid) || Date.now() - startedAt > 30_000) stale = true
      } catch {
        try {
          const info = statSync(lockPath)
          if (Date.now() - info.mtimeMs > 2_000) stale = true
        } catch {
          // Lock disappeared while inspecting it; retry immediately.
          continue
        }
      }
      if (stale) {
        try {
          unlinkSync(lockPath)
        } catch {
          // someone else cleaned it up
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for daemon startup lock: ${lockPath}`)
      }
      await sleep(25)
    }
  }
}

function readDaemonInfoFile(filePath: string): DaemonInfo | undefined {
  try {
    const raw = readFileSync(filePath, "utf8")
    const parsed = JSON.parse(raw) as Partial<DaemonInfo>
    if (
      typeof parsed.url !== "string" ||
      typeof parsed.port !== "number" ||
      typeof parsed.token !== "string" ||
      typeof parsed.pid !== "number" ||
      typeof parsed.startedAt !== "number" ||
      typeof parsed.version !== "string"
    ) {
      return undefined
    }
    return parsed as DaemonInfo
  } catch {
    return undefined
  }
}

async function isHealthy(info: DaemonInfo, timeoutMs = 700): Promise<boolean> {
  try {
    const response = await fetch(`${info.url.replace(/\/+$/, "")}/v1/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    const body = (await response.json()) as { ok?: unknown }
    return body?.ok === true
  } catch {
    return false
  }
}

function writeDaemonInfoAtomic(filePath: string, info: DaemonInfo): void {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tempPath, "wx", 0o600)
    writeFileSync(fd, `${JSON.stringify(info, null, 2)}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tempPath)
    } catch {
      // ignore
    }
    throw error
  }
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const home = resolveHome(options.home)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const daemonPath = join(home, "daemon.json")
  const lockPath = join(home, "daemon.lock")
  const dbPath = join(home, "channels.db")

  const lock = await acquireStartupLock(lockPath)

  let db: ReturnType<typeof openDatabase> | undefined
  let service: ChannelService | undefined
  let httpServer: RunningHttpServer | undefined
  let info: DaemonInfo
  let owned = false

  try {
    const existing = readDaemonInfoFile(daemonPath)
    if (existing && (await isHealthy(existing))) {
      lock.release()
      return {
        info: existing,
        owned: false,
        stop: async () => {
          // Adopted daemon: nothing to stop here.
        },
      }
    }

    db = openDatabase(dbPath)
    service = new ChannelService(db, {
      minWaitMs: options.minWaitMs ?? MIN_WAIT_TIMEOUT_MS,
      maxWaitMs: options.maxWaitMs ?? MAX_WAIT_TIMEOUT_MS,
      defaultWaitMs: options.defaultWaitMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    })
    const token = randomBytes(32).toString("hex")
    const startedAt = Date.now()
    httpServer = startHttpServer({
      service,
      token,
      version: APP_VERSION,
      pid: process.pid,
      startedAt,
      idleHeartbeatMs: options.idleHeartbeatMs,
    })
    const port = httpServer.port
    info = {
      url: `http://127.0.0.1:${port}`,
      port,
      token,
      pid: process.pid,
      startedAt,
      version: APP_VERSION,
    }
    writeDaemonInfoAtomic(daemonPath, info)
    owned = true
  } catch (error) {
    try {
      service?.shutdown()
    } catch {
      // ignore
    }
    try {
      if (httpServer) await httpServer.close()
    } catch {
      // ignore
    }
    try {
      db?.close()
    } catch {
      // ignore
    }
    lock.release()
    throw error
  }

  // Startup is complete; other starters can now inspect daemon.json.
  lock.release()

  const runningDb = db!
  const runningService = service!
  const runningHttp = httpServer!
  const ownInfo = info!
  let stopped = false

  async function stop(): Promise<void> {
    if (stopped) return
    stopped = true
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    try {
      runningService.shutdown()
    } catch {
      // ignore
    }
    try {
      await runningHttp.close()
    } catch {
      // ignore
    }
    try {
      runningDb.close()
    } catch {
      // ignore
    }
    // Remove daemon.json only if it still belongs to this daemon instance.
    try {
      const current = readDaemonInfoFile(daemonPath)
      if (current && current.token === ownInfo.token && current.pid === ownInfo.pid) {
        unlinkSync(daemonPath)
      }
    } catch {
      // ignore
    }
  }

  function onSignal(): void {
    void stop().finally(() => {
      process.exit(0)
    })
  }

  if (owned) {
    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    options.onService?.(runningService)
  }

  return { info: ownInfo, owned, stop }
}

if (import.meta.main) {
  startDaemon().then(
    (handle) => {
      if (!handle.owned) process.exit(0)
    },
    (error) => {
      console.error(
        `agent-channels daemon failed to start: ${error instanceof Error ? error.message : String(error)}`,
      )
      process.exit(1)
    },
  )
}
