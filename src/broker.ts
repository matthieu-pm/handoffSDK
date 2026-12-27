import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { request } from "node:https"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { addAbortListener, once } from "node:events"
import { pipeline } from "node:stream/promises"
import { core } from "./core.js"
import { prepare, provider, UsageMeter, type Counts } from "./provider.js"

export type Route = {
  service: string
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  path: string
  origin: string
  models?: string[]
  secret: string
  auth: "bearer" | "basic" | "x-api-key" | "api-key" | "x-goog-api-key"
}
export type Policy = { seconds: number; requests: number; tokenBudget?: number; routes: Route[] }
export type Grant = {
  archive: string
  port: number
  expires: number
  tokens: Record<string, string>
}

export type ServiceUsage = {
  requests: number
  inputTokens: number
  outputTokens: number
  tokens: number
  estimatedTokens: number
  reservedTokens: number
  revoked: boolean
}

export type Usage = {
  requests: number
  remainingRequests: number
  tokens: number
  reservedTokens: number
  remainingTokens: number | null
  services: Record<string, ServiceUsage>
}

function authorizeRoute(route: Route, secrets: NodeJS.ProcessEnv): Record<string, string> {
  const url = new URL(route.origin)
  if (
    url.protocol !== "https:" ||
    url.origin !== route.origin ||
    !/^[A-Z_][A-Z0-9_]*$/.test(route.secret)
  )
    throw new Error("Expected an HTTPS origin and an environment variable name")
  const value = secrets[route.secret]
  if (!value || !/^[\x21-\x7e]+$/.test(value))
    throw new Error("Missing or invalid provider credential")
  switch (route.auth) {
    case "bearer":
      return { authorization: "Bearer " + value }
    case "basic":
      return { authorization: "Basic " + Buffer.from(value).toString("base64") }
    default:
      return { [route.auth]: value }
  }
}

function authenticated(req: IncomingMessage, token: string) {
  const received = Buffer.from(req.headers.authorization ?? "")
  const expected = Buffer.from("Bearer " + token)
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function deny(res: ServerResponse, code: number) {
  if (res.destroyed) return
  if (res.headersSent) return void res.destroy()
  res.writeHead(code, { "cache-control": "no-store", connection: "close" })
  res.end()
}

export async function broker(file: string, policy: Policy, secrets = process.env) {
  if (
    !Array.isArray(policy?.routes) ||
    (policy.tokenBudget !== undefined && !Number.isSafeInteger(policy.tokenBudget)) ||
    policy.routes.some((route) => !route || route.models === null)
  )
    throw new Error("Invalid provider limits")
  const { archive, policy: approved }: { archive: string; policy: Policy } = JSON.parse(
    await core(["policy", file], policy),
  )
  const tokens: Record<string, string> = Object.create(null)
  const services = new Map<string, { stop: AbortController; usage: ServiceUsage }>()
  const routes = approved.routes.map((route) => {
    const api = provider(route)
    if (approved.tokenBudget != null && !api && route.method !== "GET")
      throw new Error("Unsupported route for token budget")
    if (!services.has(route.service)) {
      services.set(route.service, {
        stop: new AbortController(),
        usage: {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          tokens: 0,
          estimatedTokens: 0,
          reservedTokens: 0,
          revoked: false,
        },
      })
    }
    tokens[route.service] ??= randomBytes(32).toString("hex")
    return { ...route, api, credentials: authorizeRoute(route, secrets) }
  })
  let remaining = approved.requests
  let spent = 0
  let reserved = 0
  let stopped = false

  function available() {
    return approved.tokenBudget == null
      ? null
      : Math.max(0, approved.tokenBudget - spent - reserved)
  }

  function usage(): Usage {
    return {
      requests: approved.requests - remaining,
      remainingRequests: remaining,
      tokens: spent,
      reservedTokens: reserved,
      remainingTokens: available(),
      services: Object.fromEntries(
        Array.from(services, ([name, service]) => [name, { ...service.usage }]),
      ),
    }
  }

  function revokeService(name: string) {
    const service = services.get(name)
    if (!service || service.usage.revoked) return false
    service.usage.revoked = true
    service.stop.abort()
    return true
  }

  const active = new Set<Promise<void>>()
  const server = createServer({ maxHeaderSize: 16384, requestTimeout: 30000 }, (req, res) => {
    const task = handle(req, res).catch(() => deny(res, 502))
    active.add(task)
    task.finally(() => active.delete(task))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a TCP socket")
  const addressPort = address.port
  const expires = Date.now() + approved.seconds * 1000
  const grant: Grant = { archive, port: addressPort, expires, tokens: { ...tokens } }
  const timer = setTimeout(revoke, approved.seconds * 1000)

  function revoke() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    for (const name of services.keys()) revokeService(name)
    server.close()
    server.closeAllConnections()
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (stopped || Date.now() >= expires) return deny(res, 410)
    if (req.headers.origin || req.headers.host !== "127.0.0.1:" + addressPort) return deny(res, 403)
    const route = routes.find(
      (r) => req.method === r.method && req.url === "/" + r.service + r.path,
    )
    if (!route) return deny(res, 403)
    if (!authenticated(req, tokens[route.service])) return deny(res, 401)
    const service = services.get(route.service)!
    const { signal } = service.stop
    if (signal.aborted) return deny(res, 410)
    if (remaining === 0) return deny(res, 429)
    const abort = addAbortListener(signal, () => res.destroy())
    res.once("close", () => abort[Symbol.dispose]())
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 8 * 1024 * 1024) return deny(res, 413)
      chunks.push(chunk)
    }
    if (res.destroyed) return
    if (signal.aborted || Date.now() >= expires) return deny(res, 410)
    if (remaining === 0) return deny(res, 429)
    const prepared = prepare(Buffer.concat(chunks), route.models, route.api, available())
    if (typeof prepared === "number") return deny(res, prepared)
    remaining--
    const stats = service.usage
    stats.requests++
    reserved += prepared.reserved
    stats.reservedTokens += prepared.reserved
    let actual: Counts | undefined
    try {
      actual = await forward(req, res, route, prepared.body, signal)
    } finally {
      // A disconnect or missing usage must never refund a dispatched request.
      const cost = actual?.total ?? prepared.reserved
      reserved -= prepared.reserved
      stats.reservedTokens -= prepared.reserved
      spent += cost
      stats.tokens += cost
      stats.inputTokens += actual?.input ?? 0
      stats.outputTokens += actual?.output ?? 0
      if (!actual) stats.estimatedTokens += cost
    }
  }

  async function forward(
    req: IncomingMessage,
    res: ServerResponse,
    route: (typeof routes)[number],
    body: Buffer,
    signal: AbortSignal,
  ): Promise<Counts | undefined> {
    const headers: Record<string, string> = {
      ...route.credentials,
      "user-agent": "HandoffSDK/0.1",
      "content-type": "application/json",
      "content-length": String(body.length),
    }
    for (const name of ["accept", "anthropic-version", "anthropic-beta", "openai-beta"]) {
      const value = req.headers[name]
      if (typeof value === "string") headers[name] = value
    }
    const upstream = request(route.origin, {
      method: route.method,
      path: route.path,
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
      agent: false,
      rejectUnauthorized: true,
    })
    res.once("close", () => upstream.destroy())
    const response = once(upstream, "response")
    upstream.end(body)
    const [reply] = (await response) as [IncomingMessage]
    const code = reply.statusCode ?? 502
    if (code >= 300) {
      reply.destroy()
      deny(res, code < 400 ? 502 : code)
      return
    }
    res.writeHead(code, {
      "cache-control": "no-store",
      "content-type": reply.headers["content-type"] ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
    })
    const mime = reply.headers["content-type"]?.split(";")[0].trim().toLowerCase()
    const meter = route.api ? new UsageMeter(mime === "text/event-stream", route.api) : undefined
    if (meter) reply.on("data", (chunk) => meter.write(chunk))
    await pipeline(reply, res)
    return meter?.finish()
  }

  const closed = once(server, "close").then(async () => {
    await Promise.all(active)
    return undefined
  })
  return { grant, usage, revokeService, revoke, closed }
}
