import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { access, broker, capture } from "../dist/index.js"

const temp = mkdtempSync(join(tmpdir(), "handoff-broker-"))
const file = join(temp, "work.handoff")
const original = getCACertificates()
const secrets = { KEY: "private-provider-key" }
const responses = "/v1/responses"
const chat = "/v1/chat/completions"
const messages = "/v1/messages?beta=true"
const context = JSON.parse(readFileSync("examples/task.json"))

after(() => {
  setDefaultCACertificates(original)
  rmSync(temp, { recursive: true, force: true })
})

before(async () => {
  const workspace = join(temp, "repo")
  mkdirSync(workspace)
  execFileSync("git", ["init", "-q"], { cwd: workspace })
  writeFileSync(join(workspace, "fixture"), "test")
  execFileSync("git", ["add", "fixture"], { cwd: workspace })
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "base",
    ],
    { cwd: workspace },
  )
  await capture({ workspace, file, context })
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      "key",
      "-out",
      "cert",
    ],
    { cwd: temp, stdio: "ignore" },
  )
  setDefaultCACertificates([readFileSync(join(temp, "cert"), "utf8")])
})

function policy(origin, tokenBudget) {
  const route = { origin, method: "POST", secret: "KEY", auth: "bearer", service: "openai" }
  return {
    seconds: 60,
    requests: 10,
    tokenBudget,
    routes: [
      { ...route, path: responses, models: ["allowed"] },
      { ...route, path: chat },
      { ...route, path: messages, service: "anthropic", auth: "x-api-key" },
      { ...route, path: "/repo", method: "GET", service: "github" },
    ],
  }
}

async function setup(t, budget, respond) {
  const seen = []
  const upstream = createServer(
    {
      cert: readFileSync(join(temp, "cert")),
      key: readFileSync(join(temp, "key")),
    },
    async (req, res) => {
      let text = ""
      for await (const chunk of req) text += chunk
      const data = text ? JSON.parse(text) : null
      seen.push(data)
      respond(req.url, res, data)
    },
  )
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })
  const live = await broker(
    file,
    policy("https://127.0.0.1:" + upstream.address().port, budget),
    secrets,
  )
  t.after(live.revoke)
  function send(path, data) {
    const service = path === messages ? "anthropic" : path === "/repo" ? "github" : "openai"
    const { url, token } = access(live.grant, service)
    return fetch(url + path, {
      method: path === "/repo" ? "GET" : "POST",
      body: typeof data === "string" ? data : JSON.stringify(data),
      headers: { authorization: "Bearer " + token },
    })
  }
  return { live, seen, send }
}

test("refuses invalid model and token policies before listening", async () => {
  const base = policy("https://example.invalid")
  for (const tokenBudget of [null, 0, -1, 1.1, "100", 2 ** 53])
    await assert.rejects(broker(file, { ...base, tokenBudget }, secrets))
  for (const models of [null, [], [""], [" bad "], [1], "allowed"])
    await assert.rejects(
      broker(file, { ...base, routes: [{ ...base.routes[0], models }] }, secrets),
    )
  const unsupported = { ...base.routes[1], path: "/other" }
  await assert.rejects(broker(file, { ...base, routes: [unsupported], tokenBudget: 10 }, secrets))
})

test("exact model enforcement forwards only checked JSON and reports usage without a limit", async (t) => {
  const { send, live, seen } = await setup(t, undefined, (_, res) => {
    res.end(JSON.stringify({ usage: { input_tokens: 4, output_tokens: 7 }, text: "private-reply" }))
  })
  for (const bad of ["{", "[]", "null"]) assert.equal((await send(responses, bad)).status, 400)
  for (const model of [undefined, "Allowed", "allowed-extra", ["allowed"]]) {
    const denied = await send(responses, { model })
    assert.equal(denied.status, 403)
    assert.equal(await denied.text(), "")
  }
  const ok = await send(responses, '{"model":"denied","model":"allowed","input":"private-input"}')
  assert.equal(ok.status, 200)
  await ok.text()
  assert.deepEqual(seen, [{ model: "allowed", input: "private-input" }])
  const report = live.usage()
  assert.equal(report.remainingTokens, null)
  assert.equal(report.tokens, 11)
  assert.equal(report.requests, 1)
  assert.equal(report.remainingRequests, 9)
  assert.equal(report.services.openai.inputTokens, 4)
  assert.equal(report.services.openai.outputTokens, 7)
  assert.ok(!JSON.stringify(report).includes("private-"))
  assert.ok(!JSON.stringify(report).includes(live.grant.tokens.openai))
  report.services.openai.revoked = true
  assert.equal(live.usage().services.openai.revoked, false)
})

test(
  "reserves before dispatch, shares budget across services, reconciles and caps output",
  { timeout: 5000 },
  async (t) => {
    const pending = Promise.withResolvers()
    const { send, seen, live } = await setup(t, 200, (path, res) => {
      if (path === responses) return pending.resolve(res)
      if (path === "/repo") return res.end("{}")
      res.end(JSON.stringify({ usage: { input_tokens: 20, output_tokens: 100 } }))
    })
    const first = send(responses, { model: "allowed", max_output_tokens: 90 })
    const reply = await pending.promise
    assert.ok(live.usage().reservedTokens >= 90)
    assert.equal((await send(messages, { max_tokens: 50 })).status, 429)
    assert.equal(seen.length, 1)
    reply.end(JSON.stringify({ usage: { input_tokens: 12, output_tokens: 68, total_tokens: 80 } }))
    await (await first).text()
    assert.equal(live.usage().remainingTokens, 120)
    assert.equal(live.usage().reservedTokens, 0)
    assert.equal((await send(messages, { max_tokens: 121 })).status, 429)
    await (await send(messages, {})).text()
    assert.ok(seen[1].max_tokens > 0 && seen[1].max_tokens < 120)
    assert.equal(live.usage().tokens, 200)
    assert.equal(live.usage().remainingTokens, 0)
    assert.equal((await send(chat, {})).status, 429)
    assert.equal((await send("/repo")).status, 200)
    assert.equal(live.usage().requests, 3)
  },
)

test("rejects unbounded input, conflicting limits and output multipliers locally", async (t) => {
  const { send, live, seen } = await setup(t, 500, (_, res) => res.end())
  for (const data of [
    { max_tokens: -1 },
    { max_tokens: "2" },
    { max_tokens: null },
    { max_completion_tokens: 0 },
    { max_tokens: 2, max_completion_tokens: 3 },
    { n: 2 },
    { tools: [{ type: "web_search" }] },
    { previous_response_id: "id" },
    { messages: [{ content: [{ type: "image_url" }] }] },
  ])
    assert.equal((await send(chat, data)).status, 400)
  assert.equal((await send(chat, { messages: ["a".repeat(501)] })).status, 429)
  assert.equal(live.usage().requests, 0)
  assert.equal(seen.length, 0)
})

test(
  "passes through split SSE immediately and meters final counts once",
  { timeout: 5000 },
  async (t) => {
    const start = 'data: {"type":"response.created"}\r\n\r\n'
    const end =
      'event: response.completed\r\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":8,"output_tokens":5}}}\r\n\r\n'
    const finish = Promise.withResolvers()
    const { send, live, seen } = await setup(t, 500, (path, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      if (path === responses) {
        res.write(start + end.slice(0, -9))
        finish.promise.then(() => res.end(end.slice(-9)))
      } else if (path === messages) {
        res.write(
          'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":4,"cache_creation_input_tokens":2,"output_tokens":1}}}\n\n',
        )
        res.write('data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n')
        res.end(
          'data: {"type":"message_delta","usage":{"output_tokens":7}}\n\ndata: {"type":"message_stop"}\n\n',
        )
      } else {
        res.end(
          'data: {"usage":null}\n\ndata: {"usage":{"prompt_tokens":3,"completion_tokens":9,"total_tokens":12}}\n\ndata: [DONE]\n\n',
        )
      }
    })
    const result = await send(responses, { model: "allowed", stream: true })
    const reader = result.body.getReader()
    const first = await reader.read()
    assert.ok(Buffer.from(first.value).toString().startsWith(start))
    assert.equal(live.usage().reservedTokens, 500)
    finish.resolve()
    let text = Buffer.from(first.value).toString()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += Buffer.from(chunk.value).toString()
    }
    assert.equal(text, start + end)
    assert.equal(live.usage().tokens, 13)
    await (await send(messages, { stream: true })).text()
    await (await send(chat, { stream: true, stream_options: { include_usage: false } })).text()
    assert.equal(seen[2].stream_options.include_usage, true)
    assert.ok(seen[2].max_completion_tokens > 0)
    const report = live.usage()
    assert.equal(report.services.anthropic.inputTokens, 11)
    assert.equal(report.services.anthropic.outputTokens, 7)
    assert.equal(report.tokens, 43)
    assert.equal(report.remainingTokens, 457)
  },
)

test("missing and invalid usage consume reservations, and errors stay private", async (t) => {
  const { send, live } = await setup(t, 500, (path, res) => {
    if (path === chat) return res.writeHead(401).end("private-error")
    res.end('{"usage":{"input_tokens":1,"output_tokens":-1}}')
  })
  const denied = await send(chat, { max_tokens: 10 })
  assert.equal(denied.status, 401)
  assert.equal(await denied.text(), "")
  assert.ok(live.usage().tokens >= 10)
  await (await send(messages, {})).text()
  assert.equal(live.usage().remainingTokens, 0)
  assert.equal(live.usage().reservedTokens, 0)
  assert.equal((await send(messages, {})).status, 429)
})

test(
  "revoking a service aborts its active stream and keeps other services live",
  { timeout: 5000 },
  async (t) => {
    const closed = Promise.withResolvers()
    const { send, live } = await setup(t, 500, (path, res) => {
      if (path === messages) return res.end('{"usage":{"input_tokens":2,"output_tokens":3}}')
      res.once("close", closed.resolve)
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: {}\n\n")
    })
    const stream = await send(chat, { stream: true, max_tokens: 50 })
    const cost = live.usage().reservedTokens
    assert.equal(live.revokeService("missing"), false)
    assert.equal(live.revokeService("openai"), true)
    assert.equal(live.revokeService("openai"), false)
    await assert.rejects(stream.text())
    await closed.promise
    assert.equal((await send(responses, { model: "allowed" })).status, 410)
    assert.equal((await send(chat, {})).status, 410)
    await (await send(messages, {})).text()
    const report = live.usage()
    assert.equal(report.services.openai.revoked, true)
    assert.equal(report.services.openai.estimatedTokens, cost)
    assert.equal(report.services.anthropic.tokens, 5)
    assert.equal(report.reservedTokens, 0)
    live.revoke()
    await live.closed
    assert.equal(live.usage().services.anthropic.revoked, true)
  },
)

test(
  "concurrent reservations settle independently and shutdown drains pending calls",
  { timeout: 5000 },
  async (t) => {
    const waiting = Promise.withResolvers()
    const { send, live } = await setup(t, 300, (path, res) => {
      if (path === messages) return waiting.resolve()
      res.end('{"usage":{"total_tokens":18}}')
    })
    const pending = assert.rejects(send(messages, { max_tokens: 80 }))
    await waiting.promise
    const held = live.usage().reservedTokens
    assert.ok(held > 80)
    await (await send(chat, { max_tokens: 60 })).text()
    assert.equal(live.usage().remainingTokens, 300 - held - 18)
    assert.equal(live.usage().services.anthropic.reservedTokens, held)
    assert.equal(live.usage().services.openai.reservedTokens, 0)
    live.revoke()
    await live.closed
    assert.equal(live.usage().reservedTokens, 0)
    assert.equal(live.usage().tokens, held + 18)
    await pending
  },
)

test("a stream ending without final usage cannot release its reservation", async (t) => {
  const { live, send } = await setup(t, 300, (_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
    )
  })
  await (await send(messages, { stream: true })).text()
  assert.equal(live.usage().services.anthropic.estimatedTokens, 300)
  assert.equal((await send(chat, {})).status, 429)
})

test("partial usage cannot refund a stream without a successful terminal event", async (t) => {
  const start = { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }
  const delta = { type: "message_delta", usage: { output_tokens: 2 } }
  const error = { type: "error", error: { type: "overloaded_error" } }
  for (const [path, events] of [
    [messages, [start, delta]],
    [messages, [start, delta, error]],
    [chat, [{usage: {prompt_tokens: 10, completion_tokens: 2}}]],
    [responses, [{type: "response.failed", response: {usage: {total_tokens: 12}}}]],
  ]) {
    const { live, send } = await setup(t, 500, (_, res) => {
      res.writeHead(200, {"content-type": "text/event-stream"})
      res.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""))
    })
    await (await send(path, {model:"allowed", stream: true})).text()
    assert.equal(live.usage().remainingTokens, 0)
    assert.equal((await send(chat, {})).status, 429)
  }
})
