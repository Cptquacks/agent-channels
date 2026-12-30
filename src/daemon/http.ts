import { timingSafeEqual } from "node:crypto"
import type { DaemonEvent } from "../shared/types.ts"
import { ChannelService, ServiceError, badRequest } from "./service.ts"
import type { HistoryQuery } from "./service.ts"

export interface HttpServerOptions {
  service: ChannelService
  token: string
  version: string
  pid: number
  startedAt: number
  idleHeartbeatMs?: number
  maxBodyBytes?: number
  port?: number
  hostname?: string
}

export interface RunningHttpServer {
  server: ReturnType<typeof Bun.serve>
  port: number
  close(): Promise<void>
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_HEARTBEAT_MS = 15_000

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>
  timer: ReturnType<typeof setInterval>
  closed: boolean
}

function errorResponse(error: ServiceError): Response {
  const body: { error: { code: string; message: string; details?: unknown } } = {
    error: {
      code: error.code,
      message: error.message,
    },
  }
  if (error.details !== undefined) body.error.details = error.details
  return Response.json(body, { status: error.status, headers: { "cache-control": "no-store" } })
}

function jsonResponse(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } })
}

function authorized(header: string | null, token: string): boolean {
  if (!header) return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  const provided = Buffer.from(match[1]!, "utf8")
  const expected = Buffer.from(token, "utf8")
  if (provided.length !== expected.length) return false
  try {
    return timingSafeEqual(provided, expected)
  } catch {
    return false
  }
}

function decodeSegments(pathname: string): string[] {
  const parts = pathname.split("/").filter((part) => part.length > 0)
  try {
    return parts.map((part) => decodeURIComponent(part))
  } catch {
    throw badRequest("invalid_request", "Malformed URL encoding")
  }
}

function segmentsAre(segments: string[], expected: string[]): boolean {
  if (segments.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    if (segments[i] !== expected[i]) return false
  }
  return true
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get("content-length")
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ServiceError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`)
    }
  }
  let text = ""
  if (request.body) {
    const reader = request.body.getReader()
    const decoder = new TextDecoder()
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          try {
            await reader.cancel()
          } catch {
            // ignore
          }
          throw new ServiceError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`)
        }
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    }
  }
  if (text.trim().length === 0) {
    throw badRequest("invalid_json", "Request body must be valid JSON")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw badRequest("invalid_json", "Request body is not valid JSON")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("invalid_request", "Request body must be a JSON object")
  }
  return parsed as Record<string, unknown>
}

function parseNumberParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === "") return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw badRequest("invalid_request", `${name} must be a number`)
  return value
}

function readHistoryQuery(url: URL): HistoryQuery {
  const query: HistoryQuery = {}
  const beforeSeq = parseNumberParam(url, "beforeSeq")
  const afterSeq = parseNumberParam(url, "afterSeq")
  const limit = parseNumberParam(url, "limit")
  if (beforeSeq !== undefined) query.beforeSeq = beforeSeq
  if (afterSeq !== undefined) query.afterSeq = afterSeq
  if (limit !== undefined) query.limit = limit
  return query
}

export function startHttpServer(options: HttpServerOptions): RunningHttpServer {
  const service = options.service
  const token = options.token
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const heartbeatMs = options.idleHeartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const encoder = new TextEncoder()
  const clients = new Set<SseClient>()

  const closeClient = (client: SseClient) => {
    if (client.closed) return
    client.closed = true
    clearInterval(client.timer)
    clients.delete(client)
    try {
      client.controller.close()
    } catch {
      // stream already closed/cancelled
    }
  }

  const broadcast = (event: DaemonEvent) => {
    const chunk = encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify({ type: event.type, data: event.data })}\n\n`)
    for (const client of [...clients]) {
      if (client.closed) continue
      try {
        client.controller.enqueue(chunk)
      } catch {
        closeClient(client)
      }
    }
  }

  const unsubscribe = service.subscribe(broadcast)

  const openEvents = (request: Request): Response => {
    let clientRef: SseClient | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const client: SseClient = {
          controller,
          timer: undefined as unknown as ReturnType<typeof setInterval>,
          closed: false,
        }
        clientRef = client
        clients.add(client)
        controller.enqueue(encoder.encode(": connected\n\n"))
        client.timer = setInterval(() => {
          if (client.closed) return
          try {
            controller.enqueue(encoder.encode(": heartbeat\n\n"))
          } catch {
            closeClient(client)
          }
        }, heartbeatMs)
        const timerWithUnref = client.timer as unknown as { unref?: () => void }
        if (typeof timerWithUnref?.unref === "function") timerWithUnref.unref()
        request.signal.addEventListener(
          "abort",
          () => {
            closeClient(client)
          },
          { once: true },
        )
      },
      cancel() {
        if (clientRef) closeClient(clientRef)
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    })
  }

  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const segments = decodeSegments(url.pathname)

    // Health is the only unauthenticated route.
    if (method === "GET" && segmentsAre(segments, ["v1", "health"])) {
      return jsonResponse({ ok: true, version: options.version, pid: options.pid, startedAt: options.startedAt })
    }

    if (!authorized(request.headers.get("authorization"), token)) {
      throw new ServiceError(401, "unauthorized", "Missing or invalid Authorization bearer token")
    }

    if (method === "GET" && segmentsAre(segments, ["v1", "events"])) {
      return openEvents(request)
    }

    // ------------------------------------------------------------------
    // Agent endpoints
    // ------------------------------------------------------------------
    if (method === "POST" && segmentsAre(segments, ["v1", "agents", "register"])) {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.registerAgent(body))
    }

    if (method === "GET" && segmentsAre(segments, ["v1", "agents"])) {
      const sessionID = url.searchParams.get("sessionID")
      const allParam = url.searchParams.get("all")
      const includeAll = allParam === "1" || allParam === "true"
      return jsonResponse({ agents: service.listAgents(sessionID, includeAll) })
    }

    if (method === "POST" && segmentsAre(segments, ["v1", "agents", "heartbeat"])) {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.heartbeat(body.sessionID))
    }

    if (method === "GET" && segmentsAre(segments, ["v1", "wakes", "pending"])) {
      return jsonResponse({ wakes: service.listPendingWakes() })
    }

    if (method === "POST" && segmentsAre(segments, ["v1", "wakes", "claim"])) {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.claimWake(body.id))
    }

    if (method === "POST" && segmentsAre(segments, ["v1", "wakes", "ack"])) {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.ackWake(body.id, body.claimToken))
    }

    if (method === "POST" && segmentsAre(segments, ["v1", "wakes", "release"])) {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.releaseWake(body.id, body.claimToken))
    }

    if (method === "POST" && segmentsAre(segments, ["v1", "channels", "wait"])) {
      const body = await readJsonBody(request, maxBodyBytes)
      const result = await service.wait(body.sessionID, body, request.signal)
      return jsonResponse(result)
    }

    if (segmentsAre(segments, ["v1", "channels"])) {
      if (method === "POST") {
        const body = await readJsonBody(request, maxBodyBytes)
        return jsonResponse(service.createChannelAsAgent(body.sessionID, body))
      }
      if (method === "GET") {
        return jsonResponse({ channels: service.listChannelsAsAgent(url.searchParams.get("sessionID")) })
      }
    }

    if (
      segments.length === 4 &&
      segments[0] === "v1" &&
      segments[1] === "channels" &&
      segments[3] === "messages" &&
      (method === "GET" || method === "POST")
    ) {
      const ref = segments[2]!
      if (method === "GET") {
        const query = readHistoryQuery(url)
        return jsonResponse(service.historyAsAgent(url.searchParams.get("sessionID"), ref, query))
      }
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.sendAsAgent(body.sessionID, ref, body))
    }

    if (method === "POST" && segments.length === 4 && segments[0] === "v1" && segments[1] === "channels" && segments[3] === "members") {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.addMemberAsAgent(body.sessionID, segments[2]!, body))
    }

    if (method === "POST" && segments.length === 4 && segments[0] === "v1" && segments[1] === "channels" && segments[3] === "leave") {
      const body = await readJsonBody(request, maxBodyBytes)
      return jsonResponse(service.leaveChannel(body.sessionID, segments[2]!))
    }

    // ------------------------------------------------------------------
    // Human endpoints
    // ------------------------------------------------------------------
    if (method === "GET" && segmentsAre(segments, ["v1", "human", "agents"])) {
      const allParam = url.searchParams.get("all")
      const includeAll = allParam === "1" || allParam === "true"
      return jsonResponse({ agents: service.listAgentsAsHuman(includeAll) })
    }

    if (segmentsAre(segments, ["v1", "human", "channels"])) {
      if (method === "GET") {
        return jsonResponse({ channels: service.listChannelsAsHuman() })
      }
      if (method === "POST") {
        const body = await readJsonBody(request, maxBodyBytes)
        return jsonResponse(service.createChannelAsHuman(body))
      }
    }

    if (segments.length === 4 && segments[0] === "v1" && segments[1] === "human" && segments[2] === "channels") {
      const ref = segments[3]!
      if (method === "DELETE") {
        return jsonResponse(service.deleteChannelAsHuman(ref))
      }
    }

    if (
      segments.length === 5 &&
      segments[0] === "v1" &&
      segments[1] === "human" &&
      segments[2] === "channels" &&
      (method === "GET" || method === "POST")
    ) {
      const ref = segments[3]!
      const leaf = segments[4]!
      if (leaf === "messages" && method === "GET") {
        return jsonResponse(service.historyAsHuman(ref, readHistoryQuery(url)))
      }
      if (leaf === "messages" && method === "POST") {
        const body = await readJsonBody(request, maxBodyBytes)
        return jsonResponse(service.sendAsHuman(ref, body))
      }
      if (leaf === "read" && method === "POST") {
        const body = await readJsonBody(request, maxBodyBytes)
        return jsonResponse(service.markReadAsHuman(ref, body))
      }
      if (leaf === "members" && method === "POST") {
        const body = await readJsonBody(request, maxBodyBytes)
        return jsonResponse(service.addMemberAsHuman(ref, body))
      }
    }

    if (
      method === "DELETE" &&
      segments.length === 6 &&
      segments[0] === "v1" &&
      segments[1] === "human" &&
      segments[2] === "channels" &&
      segments[4] === "members"
    ) {
      return jsonResponse(service.removeMemberAsHuman(segments[3]!, segments[5]!))
    }

    throw new ServiceError(404, "not_found", `No route for ${method} ${url.pathname}`)
  }

  const handle = async (request: Request): Promise<Response> => {
    try {
      return await route(request)
    } catch (error) {
      if (error instanceof ServiceError) return errorResponse(error)
      console.error("[agent-channels] unhandled request error:", error)
      return errorResponse(new ServiceError(500, "internal_error", "Internal daemon error"))
    }
  }

  const server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    // Long-poll waits can last up to 120s and SSE is idle between heartbeats.
    idleTimeout: 255,
    fetch: handle,
    error: (error) => {
      console.error("[agent-channels] server error:", error)
      return errorResponse(new ServiceError(500, "internal_error", "Internal daemon error"))
    },
  })

  const port = typeof server.port === "number" ? server.port : 0

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    unsubscribe()
    for (const client of [...clients]) closeClient(client)
    // Give Bun a tick to finish closing SSE responses before stopping the server.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    try {
      await Promise.resolve(server.stop(true))
    } catch {
      // ignore
    }
  }

  return { server, port, close }
}
