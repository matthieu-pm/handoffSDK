import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { promisify } from "node:util"
import { relay, send, receive } from "../../dist/index.js"
import { leg, receiveInto } from "./leg.mjs"

const [folder, vm, port, ...numbers] = process.argv.slice(2)
assert.ok(numbers.length && numbers.every((i) => /^(10|[1-9])$/.test(i)))
assert.equal(new Set(numbers).size, numbers.length)
assert.ok(/^bx_[a-z0-9]+$/.test(vm) && /^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535)
const root = realpathSync(folder)
const route = "127.0.0.1:" + port
const server = await relay("127.0.0.1", Number(port))
const load = (path) => JSON.parse(readFileSync(path))
async function run(n) {
  const prefix = root + "/pair-" + n + "-"
  const input = prefix + "2.out"
  const last = prefix + "4.in"
  const args = (action, value) => [
    "exec",
    "--timeout",
    "540",
    vm,
    "--",
    "bash",
    "-lc",
    "cd ~/bench && export PATH=$HOME/.local/bin:$PATH && node benchmark/roundtrip/remote.mjs " +
      action +
      " " +
      n +
      " " +
      value,
  ]
  async function remote(action, value = "") {
    const { stdout } = await promisify(execFile)("boat", args(action, value)).catch((e) => ({
      stdout: e.stdout,
    }))
    const r = JSON.parse(stdout)
    if (!r.success) throw Error(r.stderr.slice(-1200))
    return JSON.parse(r.stdout.trim().split("\n").at(-1))
  }
  const sent = load(prefix + "2.finished").sent
  if (!existsSync(prefix + "3.received")) {
    const tx = await send(input, { relay: route, seconds: 60 })
    try {
      const received = await remote("receive", tx.code)
      assert.deepEqual(received, sent)
      writeFileSync(prefix + "3.received", JSON.stringify(received))
    } finally {
      tx.close()
      await tx.closed
    }
  }
  console.log(n, "Linux verified")
  const third = existsSync(prefix + "3.finished") ? load(prefix + "3.finished") : await remote("run")
  writeFileSync(prefix + "3.finished", JSON.stringify(third))
  console.log(n, "Linux", third.outcome, third.observed || third.model)
  if (!existsSync(last)) {
    const child = spawn("boat", ["--json", ...args("send", route).toSpliced(1, 0, "--stream")])
    let output = ""
    for await (const data of child.stdout) {
      output += data
      const code = output.match(/handoff-relay1\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/[\w-]{43}\/[\w-]{43}/)?.[0]
      if (code && !existsSync(last)) await receive(code, last)
    }
    assert.ok(existsSync(last), "No return archive")
  }
  const received = existsSync(prefix + "4.received")
    ? load(prefix + "4.received")
    : await receiveInto(root, n, 4, last)
  assert.deepEqual(received, third.sent)
  console.log(n, "Mac verified")
  const final = await leg(root, n, 4)
  console.log(n, final.outcome)
}
try {
  const results = await Promise.allSettled(numbers.map((i) => run(Number(i))))
  for (const [i, r] of results.entries())
    if (r.status === "rejected") {
      console.error(numbers[i], r.reason.message.replace(/handoff-relay1\S+/g, "[pairing code]"))
      process.exitCode = 1
    }
} finally {
  server.close()
}
