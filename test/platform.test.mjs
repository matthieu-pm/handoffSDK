import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { windowsAgent, windowsInclude } from "../dist/platform.js"

test("Windows resolves native agents and npm entry points without a shell", (t) => {
  const root = mkdtempSync(join(tmpdir(), "handoff path & spaces-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [agent, pkg, dir] of [
    ["codex", "@openai/codex/bin/codex.js", root],
    ["claude", "@anthropic-ai/claude-code/cli.js", join(root, "node_modules/.bin")],
  ]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, agent + ".cmd"), "exit 1")
    assert.throws(() => windowsAgent(agent, [dir]), /Cannot start/)
    const js = join(root, "node_modules", pkg)
    mkdirSync(dirname(js), { recursive: true })
    writeFileSync(js, "")
    assert.deepEqual(windowsAgent(agent, [dir]), [process.execPath, js])
    if (agent === "claude") {
      const current = join(dirname(js), "bin/claude.exe")
      mkdirSync(dirname(current))
      writeFileSync(current, "")
      assert.deepEqual(windowsAgent(agent, [dir]), [current])
    }
    const native = join(dir, agent + ".exe")
    writeFileSync(native, "")
    assert.deepEqual(windowsAgent(agent, [dir]), [native])
  }
})

test("Windows include paths use Git separators and reject drive, stream and alias paths", () => {
  assert.equal(windowsInclude("notes\\file.txt"), "notes/file.txt")
  for (const path of ["C:\\file", "C:file", "\\\\host\\share", "file:stream", ".env ", "..\\file"])
    assert.throws(() => windowsInclude(path), /relative Windows/)
})
