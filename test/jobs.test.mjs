import test from "node:test"
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { BackgroundLaunchError, capture, logs, restart, restore, status, stop } from "../dist/index.js"

const cli = resolve("dist/cli.js")
const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { timeout: 15000 })
const job = (name, script) => ({ name, command: ["node", "-e", script] })
const wait = "setTimeout(() => process.exit(0), 30000)"
const worker = job("worker", `console.log('started'); console.error('stderr'); ${wait}`)

async function fixture(t, background = [worker]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "handoff management-")))
  const workspace = join(root, "source")
  const destination = join(root, "checkout")
  const file = join(root, "task.handoff")
  const home = process.platform === "win32" ? "USERPROFILE" : "HOME"
  const previous = process.env[home]
  process.env[home] = root
  t.after(async () => {
    if (existsSync(destination)) {
      for (const { name, state } of await status(destination).catch(() => []))
        if (state === "running" || state === "starting") await stop(destination, name)
    }
    if (previous === undefined) delete process.env[home]
    else process.env[home] = previous
    rmSync(root, { force: true, recursive: true, maxRetries: 5 })
  })
  mkdirSync(workspace)
  const git = (...args) => execFileSync("git", [
    "-c", "user.email=test@example.invalid", "-c", "user.name=Test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: workspace })
  git("init", "--template=", "-q")
  writeFileSync(join(workspace, "tracked"), "tracked")
  git("add", "tracked")
  git("commit", "-qm", "base")
  await capture({
    workspace, file, background, context: { goal: "Test", messages: [], next: "Verify", services: [] },
  })
  await restore(file, workspace, destination)
  return {
    root, destination,
    start: (...choices) => restart(file, { destination, selectBackground: () => choices }),
    launch: (name, ...args) =>
      run("restart", file, "--in", destination, "--restart", name, "--yes", ...args),
  }
}

async function port() {
  const server = createServer((socket) => socket.end())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address()
  server.close()
  await once(server, "close")
  return port
}

test("independent CLI launches race for one name, persist private state and stop after CLI exit", async (t) => {
  const { destination, root, launch, start } = await fixture(t)
  assert.deepEqual(await status(destination), [])
  const attempts = await Promise.allSettled([launch("worker"), launch("worker")])
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1)
  assert.match(attempts.find((a) => a.status === "rejected").reason.stderr, /already active/)
  const [record] = JSON.parse((await run("status", "--in", destination, "--json")).stdout)
  assert.equal(record.state, "running")
  assert.equal(record.name, "worker")
  assert(record.log.startsWith(join(root, ".handoff-jobs")))
  assert.deepEqual(readdirSync(destination).sort(), [".git", "tracked"])
  const dir = dirname(record.log)
  const state = join(dir, "state.json")
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(state).mode & 0o777, 0o600)
    assert.equal(statSync(record.log).mode & 0o777, 0o600)
  }
  assert.doesNotMatch(readFileSync(state, "utf8"), /command|console|brief|env|token/)
  assert.match((await run("status", "--in", destination)).stdout, /worker +running/)
  assert.equal((await run("logs", "worker", "--in", destination)).stdout, "started\nstderr\n")
  assert.match((await run("stop", "worker", "--in", destination)).stdout, /Stopped worker/)
  assert.equal((await status(destination))[0].state, "stopped")
  await assert.rejects(stop(destination, "worker"), /not running/)
  const [next] = await start("worker")
  assert.notEqual(next.log, record.log)
  assert.equal((await stop(destination, "worker")).state, "stopped")
  assert.equal(await logs(destination, "worker"), "started\nstderr\n")
})

test("TCP readiness waits for a delayed service and rejects existing listeners and invalid checks", async (t) => {
  const tcpPort = await port()
  const web = job("web", `
    setTimeout(() => require("node:net").createServer(s => s.end())
      .listen(${tcpPort}, "127.0.0.1", () => console.log("ready")), 450)
    ${wait}
  `)
  const { destination, start, launch } = await fixture(t, [worker, web])
  await assert.rejects(start({ name: "worker", tcpPort, command: "true" }), /Expected TCP/)
  await assert.rejects(start({ name: "worker", tcpPort: 65536 }), /Expected TCP/)
  await assert.rejects(launch("worker", "--ready", "worker:echo"), /Use --ready/)
  await assert.rejects(launch("worker", "--ready", "web:1234"), /selected/)
  assert.deepEqual(await status(destination), [])
  await launch("web", "--ready", `web:${tcpPort}:5000`)
  assert.equal(await logs(destination, "web"), "ready\n")
  await assert.rejects(start({ name: "worker", tcpPort }), /already listening/)
  assert.equal((await status(destination)).find((item) => item.name === "web").state, "running")
})

test("early failure, successful one-shot, timeout and partial launches retain their outcomes", async (t) => {
  const { destination, start } = await fixture(t, [
    worker, job("fail", "console.error('oops'); process.exit(17)"),
    job("done", "console.log('done')"), job("slow", wait),
  ])
  await assert.rejects(start("worker", "fail"), (error) => {
    assert(error instanceof BackgroundLaunchError)
    assert.match(error.message, /exited with 17.*Log:/)
    assert.deepEqual(error.started.map((task) => task.name), ["worker"])
    return true
  })
  assert.equal(await logs(destination, "fail"), "oops\n")
  await start("done")
  await assert.rejects(start({ name: "slow", tcpPort: await port(), timeoutMs: 350 }), /timed out/)
  const jobs = await status(destination)
  assert.deepEqual(jobs.map((j) => [j.name, j.state]), [
    ["done", "exited"], ["fail", "failed"], ["slow", "failed"], ["worker", "running"],
  ])
  assert.equal(jobs[1].exitCode, 17)
  await assert.rejects(stop(destination, "slow"), /not running/)
})

test("stale live PID, untrusted checkout metadata and redirected logs cannot target other processes or files", async (t) => {
  const { start, destination, root } = await fixture(t, [job("done", "console.log('safe')")])
  const unrelated = spawn(process.execPath, ["-e", wait], { stdio: "ignore" })
  await once(unrelated, "spawn")
  t.after(() => {
    if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill()
  })
  const fake = join(destination, ".handoff-jobs")
  mkdirSync(fake)
  writeFileSync(join(fake, "state.json"), JSON.stringify({ pid: unrelated.pid, state: "running" }))
  await assert.rejects(stop(destination, "done"), /Unknown/)
  await assert.rejects(logs(destination, "../done"), /Invalid/)
  const [{ log }] = await start("done")
  const state = join(dirname(log), "state.json")
  const saved = JSON.parse(readFileSync(state))
  writeFileSync(state, JSON.stringify({
    ...saved, state: "running", pid: unrelated.pid, log: join(root, "secret"),
  }))
  writeFileSync(join(dirname(log), "active"), saved.id, { mode: 0o600 })
  const [[record]] = await Promise.all([
    status(destination), assert.rejects(stop(destination, "done"), /Stale/),
  ])
  assert.equal(record.state, "stale")
  assert.equal(unrelated.signalCode, null)
  assert.equal(unrelated.exitCode, null)
  await assert.rejects(start("done"), /stale lock/)
  assert.equal(await logs(destination, "done"), "safe\n")
  if (process.platform !== "win32") {
    rmSync(log)
    symlinkSync(state, log)
    await assert.rejects(logs(destination, "done"), /Unsafe/)
  }
})

test("private state cannot be placed inside the checkout or through a symlink", async (t) => {
  const { destination, root, start } = await fixture(t)
  await assert.rejects(status(root), /outside/)
  if (process.platform !== "win32") {
    symlinkSync(destination, join(root, ".handoff-jobs"))
    await assert.rejects(start("worker"), /Unsafe/)
    assert.deepEqual(readdirSync(destination).sort(), [".git", "tracked"])
  }
})

test("late exits update status and a supervisor escalates only for its still-running child", async (t) => {
  const { destination, start } = await fixture(t, [
    job("late", "setTimeout(() => process.exit(23), 650)"),
    job("stubborn", `process.on("SIGTERM", () => {}); ${wait}`),
  ])
  const [late, stubborn] = await start("late", "stubborn")
  await t.waitFor(async () => {
    assert.equal((await status(destination))[0].state, "failed")
  }, { timeout: 5000 })
  const [failed, running] = await status(destination)
  assert.equal(failed.pid, late.pid)
  assert.equal(failed.exitCode, 23)
  assert.equal(running.pid, stubborn.pid)
  const stopped = await stop(destination, "stubborn")
  assert.equal(stopped.state, "stopped")
  if (process.platform !== "win32") assert.equal(stopped.signal, "SIGKILL")
})

test("checkout case aliases resolve to one job store", async (t) => {
  const { root, destination, start } = await fixture(t)
  const alias = join(root, "CHECKOUT")
  if (!existsSync(alias)) return t.skip("Case-sensitive filesystem")
  await start("worker")
  assert.equal((await status(alias))[0].state, "running")
  assert.match(await logs(alias, "worker"), /started/)
  assert.equal((await stop(alias, "worker")).state, "stopped")
  assert.equal((await status(destination))[0].state, "stopped")
})
