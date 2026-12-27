import { leg, receiveInto } from "./leg.mjs"
import { send, receive } from "../../dist/index.js"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import assert from "node:assert/strict"

const root = realpathSync(process.argv[2])
const n = Number(process.argv[3])
const dir = root + "/pair-" + n
const stage = Number(process.argv[4])
assert.ok(Number.isInteger(n) && n >= 1 && n <= 10 && [1, 2].includes(stage))
if (stage === 2) {
  const result = JSON.parse(readFileSync(dir + "-1.finished"))
  const file = dir + "-2.in"
  if (!existsSync(file)) {
    const tx = await send(dir + "-1.out", {})
    try {
      await receive(tx.code, file)
    } finally {
      tx.close()
      await tx.closed
    }
    assert.ok(tx.claimed)
  }
  const r = existsSync(dir + "-2.received")
    ? JSON.parse(readFileSync(dir + "-2.received"))
    : await receiveInto(root, n, 2, file)
  assert.deepEqual(result.sent, r)
}
console.log(await leg(root, n, stage))
