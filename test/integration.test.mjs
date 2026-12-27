import test from "node:test"
import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
  existsSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:https"
import { setDefaultCACertificates, getCACertificates } from "node:tls"
import { once } from "node:events"
import { capture, inspect, restore, prompt, launch, access, broker } from "../dist/index.js"

const context = JSON.parse(readFileSync("examples/task.json"))
const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim()
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "handoff-test-"))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const repo = join(temp, "source repo"),
    file = join(temp, "work.handoff"),
    dest = join(temp, "restored"),
    seed = join(temp, "seed")
  mkdirSync(repo)
  git(repo, "init", "-q")
  writeFileSync(join(repo, "a"), "before")
  git(repo, "add", "a")
  git(repo, "commit", "-qm", "shared")
  git(temp, "clone", "--no-local", "-q", repo, seed)
  const options = { workspace: repo, file, context }
  return { temp, repo, file, dest, seed, options }
}

test("shares local commits, binary edits and selected files while leaving the source intact", async (t) => {
  const { repo, file, dest, seed, options } = fixture(t)
  writeFileSync(join(repo, "a"), "local commit")
  git(repo, "commit", "-qam", "local")
  writeFileSync(join(repo, "a"), "staged")
  git(repo, "add", "a")
  writeFileSync(join(repo, "a"), Buffer.from([0, 255, 1, 2]))
  writeFileSync(join(repo, ".env"), "PRIVATE_SENTINEL")
  writeFileSync(join(repo, "notes 文"), "include me")
  const before = git(repo, "status", "--porcelain")
  const result = await capture({ ...options, base: "HEAD~1", include: ["notes 文"] })
  assert.deepEqual(await inspect(file), result)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.match(await prompt(file), /Retry-After/)
  assert.equal(git(repo, "status", "--porcelain"), before)
  assert.deepEqual(await restore(file, seed, dest), result)
  assert.equal(git(dest, "rev-parse", "HEAD"), git(repo, "rev-parse", "HEAD"))
  assert.equal(git(dest, "show", ":a"), "staged")
  assert.deepEqual(readFileSync(join(dest, "a")), readFileSync(join(repo, "a")))
  assert.equal(readFileSync(join(dest, "notes 文"), "utf8"), "include me")
  assert.equal(existsSync(join(dest, ".env")), false)
  await assert.rejects(restore(file, seed, dest))
  assert.equal(git(dest, "show", ":a"), "staged")
  await assert.rejects(capture(options))
})

test("rejects unsafe capture, changed context, malformed archives and unknown versions", async (t) => {
  const { repo, file, dest, seed, options } = fixture(t)
  writeFileSync(join(repo, ".env"), "SYNTHETIC")
  await assert.rejects(capture({ ...options, include: [".env"] }))
  await assert.rejects(
    capture({ ...options, context: { ...context, messages: [{ role: "system", text: "x" }] } }),
  )
  await capture(options)
  await restore(file, seed, dest)
  const saved = JSON.parse(readFileSync(file))
  saved.data.manifest.context.goal = "edited"
  writeFileSync(file, JSON.stringify(saved))
  await assert.rejects(inspect(file), /checksum/i)
  saved.data.manifest.version = 4
  writeFileSync(file, JSON.stringify(saved))
  await assert.rejects(inspect(file), /version/i)
  writeFileSync(file, "{")
  await assert.rejects(inspect(file))
})

test("per-service grant proxies real HTTPS, enforces route, token, budget and revocation", async (t) => {
  const { temp, file, options } = fixture(t)
  await capture(options)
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
  const cert = readFileSync(join(temp, "cert"))
  const original = getCACertificates()
  setDefaultCACertificates([cert.toString()])
  t.after(() => setDefaultCACertificates(original))
  const seen = []
  const upstream = createServer({ cert, key: readFileSync(join(temp, "key")) }, async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    seen.push([req.headers.authorization, req.headers["x-api-key"], req.headers.cookie, req.url, body])
    if (req.url === "/redirect") return res.writeHead(302, { location: "https://example.invalid" }).end()
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "set-cookie": "secret",
      "x-api-key": randomUUID(),
    })
    res.write("data: hello\n\n")
    res.end("data: [DONE]\n\n")
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => upstream.close())
  const origin = "https://127.0.0.1:" + upstream.address().port
  const route = {
    service: "openai",
    method: "POST",
    path: "/v1/responses",
    origin,
    secret: "KEY",
    auth: "bearer",
  }
  const policy = {
    seconds: 60,
    requests: 3,
    routes: [
      route,
      { ...route, path: "/redirect" },
      { ...route, service: "anthropic", path: "/v1/messages", auth: "x-api-key" },
    ],
  }
  const secrets = { KEY: randomUUID() }
  await assert.rejects(
    broker(file, { ...policy, routes: [{ ...route, service: "undeclared" }] }, secrets),
  )
  await assert.rejects(
    broker(file, { ...policy, routes: [{ ...route, origin: "http://example.org" }] }, secrets),
  )
  await assert.rejects(broker(file, policy, {}))
  const live = await broker(file, policy, secrets)
  t.after(live.revoke)
  const ai = access(live.grant, "openai"),
    claude = access(live.grant, "anthropic")
  assert.ok(!JSON.stringify(live.grant).includes(secrets.KEY))
  const send = (url, token) =>
    fetch(url, {
      method: "POST",
      body: "{}",
      headers: { authorization: "Bearer " + token, cookie: "private", "x-api-key": randomUUID() },
    })
  const url = ai.url + route.path
  assert.equal((await send(url, claude.token)).status, 401)
  assert.equal((await send(url + "?other", ai.token)).status, 403)
  assert.equal((await fetch(url)).status, 403)
  const ok = await send(url, ai.token)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get("set-cookie"), null)
  assert.equal(ok.headers.get("x-api-key"), null)
  assert.equal(await ok.text(), "data: hello\n\ndata: [DONE]\n\n")
  assert.equal((await send(ai.url + "/redirect", ai.token)).status, 502)
  assert.equal((await send(claude.url + "/v1/messages", claude.token)).status, 200)
  assert.equal((await send(url, ai.token)).status, 429)
  assert.equal(seen.length, 3)
  assert.deepEqual(seen[0], ["Bearer " + secrets.KEY, undefined, undefined, route.path, "{}"])
  assert.deepEqual(seen[2], [undefined, secrets.KEY, undefined, "/v1/messages", "{}"])
  live.revoke()
  await live.closed
  await assert.rejects(send(url, ai.token))
})

test("expires live grants automatically", { timeout: 5000 }, async (t) => {
  const { file, options } = fixture(t)
  await capture(options)
  const policy = JSON.parse(readFileSync("examples/routes.json"))
  const live = await broker(
    file,
    { ...policy, seconds: 1 },
    { OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake", GITHUB_TOKEN: "fake" },
  )
  await live.closed
  assert.throws(() => access(live.grant, "github"))
})

test("launchers pass the prompt through stdin and expose only one temporary token", async (t) => {
  const { temp, file, options, dest, seed } = fixture(t)
  await capture(options)
  await restore(file, seed, dest)
  await assert.rejects(launch(file, dest, "codex", { archive: "wrong" }), /another handoff/)
  const old = process.env.PATH
  process.env.PATH = temp + ":" + old
  t.after(() => {
    process.env.PATH = old
  })
  const grant = {
    archive: JSON.parse(readFileSync(file)).sha256,
    port: 12345,
    expires: Date.now() + 60000,
    tokens: { openai: "a".repeat(64), anthropic: "b".repeat(64) },
  }
  for (const name of ["codex", "claude"]) {
    writeFileSync(
      join(temp, name),
      '#!/bin/sh\ncat > input\nprintf "%s\\n" "$@" > argv\nprintf "%s" "$HANDOFF_ACCESS$ANTHROPIC_AUTH_TOKEN" > token\n',
      { mode: 0o700 },
    )
    await launch(file, dest, name, grant)
    assert.equal(readFileSync(join(dest, "input"), "utf8"), await prompt(file))
    assert.equal(
      readFileSync(join(dest, "token"), "utf8"),
      name === "codex" ? grant.tokens.openai : grant.tokens.anthropic,
    )
    const argv = readFileSync(join(dest, "argv"), "utf8")
    assert.match(argv, name === "codex" ? /model_provider/ : /-p/)
    assert.ok(!argv.includes(grant.tokens.openai) && !argv.includes(grant.tokens.anthropic))
  }
})

test("launch grants edits by default, commands on request, and rejects unknown levels", async (t) => {
  const { temp, file, options, dest, seed } = fixture(t)
  await capture(options)
  await restore(file, seed, dest)
  const old = process.env.PATH
  process.env.PATH = temp + ":" + old
  t.after(() => {
    process.env.PATH = old
  })
  const network = "sandbox_workspace_write.network_access="
  const claude = ["-p", "--output-format", "json", "--permission-mode", "acceptEdits"]
  const codex = ["exec", "--sandbox", "workspace-write", "-c"]
  const expected = {
    claude: { edits: claude, commands: [...claude, "--allowedTools", "Bash"] },
    codex: {
      edits: [...codex, network + "false", "-"],
      commands: [...codex, network + "true", "-"],
    },
  }
  for (const [name, levels] of Object.entries(expected)) {
    writeFileSync(join(temp, name), '#!/bin/sh\ncat > /dev/null\nprintf "%s\\n" "$@" > argv\n', {
      mode: 0o700,
    })
    const argv = () => readFileSync(join(dest, "argv"), "utf8").trim().split("\n")
    await launch(file, dest, name)
    assert.deepEqual(argv(), levels.edits)
    await launch(file, dest, name, undefined, "commands")
    assert.deepEqual(argv(), levels.commands)
    rmSync(join(dest, "argv"))
    for (const level of ["all", "toString", null])
      await assert.rejects(launch(file, dest, name, undefined, level), /edits or commands/)
    assert.ok(!existsSync(join(dest, "argv")))
  }
})

test("launch keeps custom agent config folders and withholds API keys", async (t) => {
  const { temp, file, options, dest, seed } = fixture(t)
  await capture(options)
  await restore(file, seed, dest)
  const changes = {
    PATH: temp + ":" + process.env.PATH,
    CLAUDE_CONFIG_DIR: join(temp, "claude-config"),
    CODEX_HOME: join(temp, "codex-config"),
    ANTHROPIC_API_KEY: "private",
    OPENAI_API_KEY: "private",
  }
  for (const [key, value] of Object.entries(changes)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  for (const name of ["codex", "claude"]) {
    writeFileSync(join(temp, name), "#!/bin/sh\ncat > /dev/null\nenv > seen\n", { mode: 0o700 })
    await launch(file, dest, name)
    const seen = readFileSync(join(dest, "seen"), "utf8")
    assert.ok(seen.includes("CLAUDE_CONFIG_DIR=" + changes.CLAUDE_CONFIG_DIR))
    assert.ok(seen.includes("CODEX_HOME=" + changes.CODEX_HOME))
    assert.doesNotMatch(seen, /API_KEY/)
  }
})

test("CLI reports blocked Claude actions and errors instead of success", async (t) => {
  const { spawnSync } = await import("node:child_process")
  const { temp, file, options, dest, seed } = fixture(t)
  await capture(options)
  const env = { PATH: temp + ":" + process.env.PATH, HOME: temp }
  const run = (...args) =>
    spawnSync(resolve("dist/cli.js"), args, { cwd: temp, env, encoding: "utf8", input: "" })
  const claude = (output, code = 0) => {
    writeFileSync(join(temp, "output"), typeof output === "string" ? output : JSON.stringify(output))
    writeFileSync(join(temp, "claude"), `#!/bin/sh\ncat > /dev/null\ncat ../output\nexit ${code}\n`, {
      mode: 0o700,
    })
  }
  const done = { type: "result", is_error: false, result: "All done", permission_denials: [] }
  const denial = { tool_name: "Bash", tool_input: { command: "node check.mjs\u001b[2J" } }
  const denied = { ...done, permission_denials: [denial, denial] }
  const resumeArgs = ["resume", file, "--seed", seed, "--to", dest, "--agent", "claude", "--yes"]

  claude(denied)
  assert.match(run(...resumeArgs, "--allow", "all").stderr, /edits or commands/)
  assert.ok(!existsSync(dest))
  const first = run(...resumeArgs)
  assert.equal(first.status, 1)
  assert.equal(first.stdout, "All done\n")
  assert.match(first.stderr, /Allow       edit files in the checkout/)
  assert.equal(first.stderr.split("Bash: node check.mjs").length, 2)
  assert.ok(!first.stderr.includes("\u001b"))
  assert.match(first.stderr, /--allow commands/)

  const again = (...extra) => run("launch", file, "--in", dest, "--agent", "claude", ...extra)
  const second = again("--allow", "commands")
  assert.equal(second.status, 1)
  assert.doesNotMatch(second.stderr, /--allow commands/)

  for (const output of [done, [{ type: "system" }, done]]) {
    claude(output)
    const ok = again()
    assert.deepEqual([ok.status, ok.stdout, ok.stderr], [0, "All done\n", ""])
  }
  claude("plain text")
  assert.deepEqual([again().status, again().stdout], [0, "plain text\n"])
  claude({ ...done, is_error: true, result: "Out of credits" })
  const failed = again()
  assert.deepEqual([failed.status, failed.stdout], [1, "Out of credits\n"])
  claude({ ...done, result: "Partial" }, 3)
  const crashed = again()
  assert.deepEqual([crashed.status, crashed.stdout], [1, "Partial\n"])
  assert.match(crashed.stderr, /exited with 3/)
  assert.match(run("receive", "code", "--allow", "commands").stderr, /Missing --agent/)
})

test(
  "CLI imports visible Carbon dialogue, restores and revokes a private grant on shutdown",
  { timeout: 10000 },
  async (t) => {
    const { spawn } = await import("node:child_process")
    const { temp, file, repo, seed, dest } = fixture(t)
    const cli = resolve("dist/cli.js")
    const run = (...args) => execFileSync(cli, args, { encoding: "utf8" })
    const log = join(temp, "events.jsonl"),
      task = join(temp, "task.json"),
      grant = join(temp, "access.grant")
    const events = [
      { subagent: null, payload: { type: "user_message", text: "hello" } },
      { subagent: { id: "a" }, payload: { type: "assistant_text", text: "private" } },
      { payload: { type: "tool_call_completed", text: "private" } },
      { payload: { type: "assistant_text", text: "world" } },
    ]
    writeFileSync(log, events.map((e) => JSON.stringify(e)).join("\n"))
    const docs = run(
      "transcript",
      log,
      "--format",
      "carbon",
      "--goal",
      "Test",
      "--service",
      "anthropic",
      "--service",
      "openai",
      "--service",
      "github",
    )
    assert.equal(JSON.parse(docs).messages.length, 2)
    assert.ok(!docs.includes("private"))
    writeFileSync(task, docs)
    run("capture", file, "--workspace", repo, "--context", task)
    run("restore", file, "--seed", seed, "--to", dest)
    assert.match(run("prompt", file), /hello/)
    const fakeKey = randomUUID()
    const child = spawn(cli, ["broker", file, "--policy", "examples/routes.json", "--grant", grant], {
      env: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: fakeKey,
        ANTHROPIC_API_KEY: fakeKey,
        GITHUB_TOKEN: fakeKey,
      },
    })
    t.after(() => child.kill())
    const closed = once(child, "close")
    const [msg] = await Promise.race([
      once(child.stdout, "data"),
      closed.then(() => {
        throw Error("broker stopped early")
      }),
    ])
    assert.match(msg.toString(), /Listening/)
    assert.equal(statSync(grant).mode & 0o777, 0o600)
    const contents = readFileSync(grant, "utf8")
    assert.ok(!contents.includes(fakeKey))
    const { port } = JSON.parse(contents)
    assert.equal(
      (await fetch("http://127.0.0.1:" + port + "/github/repos/carbonhq-labs/cloud-ade")).status,
      401,
    )
    child.stdin.write("usage\n")
    const [stats] = await once(child.stdout, "data")
    assert.equal(JSON.parse(stats.toString()).services.github.revoked, false)
    child.stdin.write("revoke github\n")
    const [notice] = await once(child.stdout, "data")
    assert.match(notice.toString(), /Revoked/)
    child.kill("SIGTERM")
    await closed
    assert.ok(!existsSync(grant))
  },
)

test("sensitive paths in intermediate commits block packaging", async (t) => {
  const { repo, options, file } = fixture(t)
  writeFileSync(join(repo, ".env"), "not-a-real-key")
  git(repo, "add", "-f", ".env")
  git(repo, "commit", "-qm", "added")
  git(repo, "rm", "-q", ".env")
  git(repo, "commit", "-qm", "removed")
  await assert.rejects(capture({ ...options, base: "HEAD~2" }), /Sensitive filename/)
  assert.ok(!existsSync(file))
})

test("inspection shows precise changes, verifies review metadata and reads v1", async (t) => {
  const { repo, file, options, dest, seed } = fixture(t)
  const { describe } = await import("../dist/index.js")
  const { createHash } = await import("node:crypto")
  writeFileSync(join(repo, "a"), "commit")
  git(repo, "commit", "-qam", "Fix retries")
  writeFileSync(join(repo, "a"), "staged")
  git(repo, "add", "a")
  writeFileSync(join(repo, "a"), "changed again")
  const task = await capture({ ...options, base: "HEAD~" })
  const review = await describe(file)
  assert.match(review, /Local commits \(1\)\n  \w+ Fix retries/)
  for (const section of ["Committed", "Staged", "Working files"]) {
    assert.ok(review.includes(section + " (1)\n  M  a"), review)
  }
  const archive = JSON.parse(readFileSync(file))
  archive.data.review.commits = "fake"
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(inspect(file), /checksum/)
  delete archive.data.review
  archive.data.manifest.version = 1
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.data)).digest("hex")
  writeFileSync(file, JSON.stringify(archive))
  assert.match(await describe(file), /Legacy/)
  const { send, receive } = await import("../dist/index.js")
  const live = await send(file, { host: "127.0.0.1" })
  t.after(live.close)
  await receive(live.code, file + ".received")
  await live.closed
  assert.deepEqual(await restore(file + ".received", seed, dest), { ...task, version: 1 })
})

test("redacts task text, blocks credentials in staged, working and intermediate objects", async (t) => {
  const { repo, file, options } = fixture(t)
  const value = "sk-proj-" + "X".repeat(34)
  const context = {
    ...options.context,
    goal: "Use " + value,
    next: "Authorization: Bearer " + value,
    messages: [{ role: "user", text: "PASSWORD=sample_password_123" }],
  }
  await capture({ ...options, context })
  assert.doesNotMatch(readFileSync(file, "utf8"), /XXXX|sample_password/)
  assert.match(await prompt(file), /REDACTED/)
  const path = join(repo, "a")
  const fail = async (extra = {}) => {
    await assert.rejects(
      capture({ ...options, file: file + ".bad", ...extra }),
      (e) => /credential in Git/.test(e.message) && !e.message.includes(value),
    )
    assert.ok(!existsSync(file + ".bad"))
  }
  writeFileSync(path, value)
  await fail()
  git(repo, "add", "a")
  writeFileSync(path, "clean")
  await fail()
  git(repo, "commit", "-qm", "introduced")
  git(repo, "commit", "-qam", "removed")
  await fail({ base: "HEAD~2" })
  git(repo, "commit", "--allow-empty", "-qm", value)
  await fail({ base: "HEAD~" })
})

test("shared files are excluded from the pack when capturing HEAD", async (t) => {
  const { repo, file, options } = fixture(t)
  writeFileSync(join(repo, "a"), "ghp_" + "Z".repeat(40))
  git(repo, "commit", "-qam", "shared fixture")
  await capture(options)
  const pack = Buffer.from(JSON.parse(readFileSync(file)).data.pack, "base64")
  assert.equal(pack.readUInt32BE(8), 0)
})

test("CLI selects the active conversation only, handles ambiguity and resumes with approval", async (t) => {
  const { temp, repo, seed, dest } = fixture(t)
  const logs = join(temp, ".codex", "sessions")
  mkdirSync(logs, { recursive: true })
  const env = { PATH: temp + ":" + process.env.PATH, HOME: temp }
  const run = (...args) =>
    execFileSync(resolve("dist/cli.js"), args, {
      cwd: repo,
      env,
      encoding: "utf8",
      stdio: "pipe",
    })
  for (const id of ["active", "other"]) {
    writeFileSync(
      join(logs, id + ".jsonl"),
      [
        { type: "session_meta", payload: { cwd: repo, id } },
        { type: "response_item", payload: { type: "message", role: "user", content: "Keep " + id } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    )
  }
  assert.throws(() => run("capture"), /Several conversations/)
  env.CODEX_THREAD_ID = "active"
  for (const option of ["--context", "--session"]) {
    assert.throws(() => run("capture", option, ""), new RegExp("Missing value for " + option))
  }
  assert.throws(() => run("send", ""), /nonempty filename/)
  assert.ok(!existsSync(join(repo, "task.handoff")))
  run("capture")
  assert.equal(JSON.parse(run("inspect", "task.handoff", "--json")).context.goal, "Keep active")
  assert.match(run("inspect", "task.handoff"), /1 messages?/)
  writeFileSync(join(temp, "codex"), "#!/bin/sh\ncat > continued.txt\n", { mode: 0o700 })
  const args = ["resume", "task.handoff", "--seed", seed, "--to", dest, "--agent", "codex"]
  assert.throws(() => run(...args), /--yes/)
  const invalid = join(temp, "invalid.grant")
  writeFileSync(invalid, "null", { mode: 0o600 })
  assert.throws(() => run(...args, "--yes", "--grant", invalid), /Invalid grant/)
  assert.ok(!existsSync(dest))
  run(...args, "--yes")
  assert.match(readFileSync(join(dest, "continued.txt"), "utf8"), /Keep active/)
})

test(
  "CLI sends a compact task through a relay and resumes with a stand-in Claude",
  { timeout: 20000 },
  async (t) => {
    const { spawn } = await import("node:child_process")
    const { createInterface } = await import("node:readline")
    const { temp, repo, seed, dest, file } = fixture(t)
    const cli = resolve("dist/cli.js")
    const env = { PATH: temp + ":" + process.env.PATH, HOME: temp }
    const start = (...args) => {
      const child = spawn(cli, args, { env, cwd: repo })
      t.after(() => {
        if (child.exitCode === null) child.kill()
      })
      const line = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let errors = ""
      child.stderr.on("data", (chunk) => (errors += chunk.toString()))
      const closed = once(child, "close")
      return {
        async read() {
          const { value } = await line.next()
          assert.ok(value, errors)
          return value
        },
        async finished() {
          const [code] = await closed
          assert.equal(code, 0, errors)
        },
        child,
      }
    }
    const relay = start("relay", "--port", "0")
    const address = (await relay.read()).split(" ").at(-1)
    const log = join(temp, "chat.jsonl")
    writeFileSync(
      log,
      JSON.stringify({ payload: { type: "user_message", text: "Keep APIs stable. Next run tests." } }),
    )
    writeFileSync(join(repo, "a"), "ready to send")
    writeFileSync(join(repo, "excluded"), "untracked")
    const sender = start("send", "--relay", address, "--session", log, "--format", "carbon", "--compact")
    const code = await sender.read()
    assert.ok(code.startsWith("handoff-relay1/"))
    writeFileSync(join(temp, "claude"), "#!/bin/sh\ncat > continued.txt\n", { mode: 0o700 })
    const receiver = start(
      "receive",
      "--output",
      file,
      "--agent",
      "claude",
      "--seed",
      seed,
      "--to",
      dest,
      "--yes",
    )
    receiver.child.stdin.end(code + "\n")
    await Promise.all([receiver.finished(), sender.finished()])
    assert.match(readFileSync(join(dest, "continued.txt"), "utf8"), /Constraints/)
    assert.equal(readFileSync(join(dest, "a"), "utf8"), "ready to send")
    assert.equal(existsSync(join(dest, "excluded")), false)
    relay.child.kill("SIGTERM")
    await relay.finished()
  },
)

test("an empty index can travel after staging deletion of the last file", async (t) => {
  const { repo, options, file, seed, dest } = fixture(t)
  git(repo, "rm", "-q", "a")
  await capture(options)
  await restore(file, seed, dest)
  assert.equal(git(dest, "status", "--porcelain"), "D  a")
  assert.equal(existsSync(join(dest, "a")), false)
})

test("capture redacts broker assignments, passphrases, pairing codes and Basic headers and rejects them in Git", async (t) => {
  const { repo, options, file } = fixture(t)
  const token = randomUUID().replaceAll("-", "").repeat(2)
  const basic = Buffer.from("test:" + randomUUID()).toString("base64")
  const pairing = "x".repeat(43)
  const values = [
    `export HANDOFF_ACCESS="${token}"`,
    `Authorization: Basic ${basic}`,
    'passphrase="my long private phrase"',
    'passphrase: several words together',
    'passphrase=sample.with.dots',
    '{"passphrase":\n  "synthetic12345"}',
    'passphrase:\n  following line value',
    'passphrase=\r\n"secondary.example"',
    'PASSPHRASE=synthétique$phrase',
    '{"passphrase":"tiny"}',
    'handoff_pass_phrase=synthetic funny words',
    'passphrase: "éá👋"',
    `handoff2/127.0.0.1/4444/${pairing}/${pairing}`,
    `handoff-relay2/example.org:7777/${"a".repeat(32)}/${pairing}/${pairing}`,
  ]
  await capture({ ...options, context: { ...options.context, goal: values.join("\n") } })
  const raw = readFileSync(file, "utf8")
  const secrets = [
    token, basic, "my long private phrase", pairing, "several words", "sample.with.dots",
    "following line value", "synthetic12345", "secondary.example", "synthétique", "tiny", "funny words", "éá👋",
  ]
  for (const value of secrets) assert.ok(!raw.includes(value))
  for (const text of values) {
    writeFileSync(join(repo, "a"), text)
    await assert.rejects(capture({ ...options, file: file + ".bad" }), /credential in Git/)
    assert.ok(!existsSync(file + ".bad"))
  }
})

test("deleted paths with credentials cannot escape in the review", async (t) => {
  const { repo, options, file } = fixture(t)
  const name = "ghp_" + "Z".repeat(36)
  writeFileSync(join(repo, name), "ordinary file")
  git(repo, "add", name)
  git(repo, "commit", "-qm", "base filename")
  git(repo, "rm", "-q", name)
  await assert.rejects(
    capture(options),
    (e) => /credential in review/.test(e.message) && !e.message.includes(name),
  )
  assert.ok(!existsSync(file))
})

test("capture reads complete metadata and never falls back from an unreadable active session", (t) => {
  const { temp, repo, file } = fixture(t)
  const logs = join(temp, ".codex", "sessions")
  mkdirSync(logs, { recursive: true })
  const env = { PATH: process.env.PATH, HOME: temp, CODEX_THREAD_ID: "active" }
  const run = () =>
    execFileSync(resolve("dist/cli.js"), ["capture", file], { cwd: repo, env, stdio: "pipe" })
  for (const id of ["other", "active"]) {
    const header = {
      type: "session_meta",
      payload: { cwd: repo, id },
      extra: id === "active" ? "x".repeat(1048576) : "",
    }
    const message = { type: "response_item", payload: { type: "message", role: "user", content: id } }
    writeFileSync(join(logs, id + ".jsonl"), JSON.stringify(header) + "\n" + JSON.stringify(message))
  }
  run()
  assert.equal(JSON.parse(readFileSync(file)).data.manifest.context.goal, "active")
  rmSync(file)
  writeFileSync(join(logs, "active.jsonl"), "{")
  assert.throws(run, /active conversation/i)
  assert.ok(!existsSync(file))
})

test("a rejected pack removes only the newly created destination", async (t) => {
  const { options, file, dest, seed } = fixture(t)
  const { createHash } = await import("node:crypto")
  await capture(options)
  const archive = JSON.parse(readFileSync(file))
  archive.data.pack = Buffer.from("invalid pack").toString("base64")
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.data)).digest("hex")
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(restore(file, seed, dest), /index-pack/)
  assert.ok(!existsSync(dest))
  assert.ok(existsSync(join(seed, ".git")))
})

test("Unix handoffs retain literal colons and backslashes", { skip: process.platform === "win32" }, async (t) => {
  const { repo, options, file, seed, dest } = fixture(t)
  writeFileSync(join(repo, "meeting:notes"), "staged")
  git(repo, "add", "--", "meeting:notes")
  writeFileSync(join(repo, "literal\\name"), "extra")
  await capture({ ...options, include: ["literal\\name"] })
  await restore(file, seed, dest)
  assert.equal(git(dest, "show", ":meeting:notes"), "staged")
  assert.equal(readFileSync(join(dest, "literal\\name"), "utf8"), "extra")
})

test("capture applies the source Git line endings without importing other global settings", async (t) => {
  const { repo, temp, options, file, dest, seed } = fixture(t)
  const config = join(temp, "global.gitconfig")
  writeFileSync(config, "[core]\n\tautocrlf = true\n\teol = crlf\n")
  const old = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = config
  t.after(() => {
    if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = old
  })
  writeFileSync(join(repo, "a"), "clean\r\n")
  git(repo, "commit", "-qam", "text")
  assert.equal(git(repo, "status", "--porcelain"), "")
  const task = await capture({ ...options, base: "HEAD~" })
  assert.equal(task.repo.work, task.repo.index)
  writeFileSync(join(repo, "a"), "edited\r\n")
  const changed = file + ".edited"
  await capture({ ...options, file: changed, base: "HEAD~" })
  await restore(changed, seed, dest)
  assert.equal(readFileSync(join(dest, "a"), "utf8"), "edited\n")
  git(repo, "config", "core.autocrlf", "false")
  await capture({ ...options, file: file + ".raw", base: "HEAD~" })
  await restore(file + ".raw", seed, dest + ".raw")
  assert.equal(readFileSync(join(dest + ".raw", "a"), "utf8"), "edited\r\n")
})

test("non-UTF-8 Git paths survive capture and restore on Linux", { skip: process.platform !== "linux" }, async (t) => {
  const { repo, options, file, seed, dest } = fixture(t)
  const name = (dir) => Buffer.concat([Buffer.from(join(dir, "note-")), Buffer.from([0xff])])
  writeFileSync(name(repo), "content")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "add note")
  await capture({ ...options, base: "HEAD~" })
  await restore(file, seed, dest)
  assert.equal(readFileSync(name(dest), "utf8"), "content")
})

test("passphrase declarations and lookups travel but literal assignments do not", async (t) => {
  const { repo, options, file } = fixture(t)
  const code = [
    "export type SealOptions = { passphrase: string | Buffer; sign?: string }",
    "const passphrase = await readSecret()",
    "const key = { passphrase: process.env.SECRET }",
  ].join("\n")
  writeFileSync(join(repo, "a"), code)
  await capture(options)
  writeFileSync(join(repo, "a"), code + '\nconst passphrase = "sample.with.dots"')
  await assert.rejects(capture({ ...options, file: file + ".bad" }), /credential in Git/)
})
