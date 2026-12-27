import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const brief = [
  "Finish retryDelay(status, retryAfter, attempt, nowMs) in retry.mjs. Return milliseconds or null.",
  "Retry only 429 and 503, only on integer attempts 0 through 3. Otherwise return null.",
  "For a string header, trim whitespace. Accept unsigned decimal integer seconds (including zero)",
  "or a canonical IMF-fixdate that round-trips exactly via Date.toUTCString().",
  "Subtract nowMs for dates. Clamp valid delays to 0..30000 ms, including huge seconds.",
  "Missing or invalid headers use 250 * 2 ** attempt ms. No dependencies or actual sleeping.",
].join(" ")

export const context = {
  goal: "Finish the HTTP client's retry delay calculation.",
  messages: [
    { role: "user", text: "Keep retryDelay synchronous and preserve the existing signature." },
    { role: "assistant", text: "Status guards and seconds are in place. Date.parse accepts inputs like 1.5 as dates. Check the UTC string round trip before trusting the timestamp." },
  ],
  next: "Handle HTTP dates and run node --test. The new date regression test should pass.",
  services: [],
}

export const sizes = [
  { files: 3, bytes: 0 },
  { files: 250, bytes: 128 * 1024 },
  { files: 2000, bytes: 1024 * 1024 },
]

export function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_AUTHOR_NAME: "Benchmark",
      GIT_AUTHOR_EMAIL: "bench@example.invalid",
      GIT_COMMITTER_NAME: "Benchmark",
      GIT_COMMITTER_EMAIL: "bench@example.invalid",
    },
  })
}

const start = "export function retryDelay(status, retryAfter, attempt, nowMs) {\n"
const guard = start + "  if (status !== 429 && status !== 503) return null\n"
const staged = guard + "  if (!Number.isInteger(attempt) || attempt < 0 || attempt > 3) return null\n"
const fallback = "  return 250 * 2 ** attempt\n}\n"
const testImports = 'import assert from "node:assert/strict"\nimport { retryDelay } from "./retry.mjs"\n'

export function fixture(root, { files, bytes } = sizes[0]) {
  const seed = join(root, "seed")
  const workspace = join(root, "source")
  const file = join(root, "task.handoff")
  mkdirSync(seed)
  git(seed, "init", "-q", "--template=", "-b", "main", "--object-format=sha1")
  writeFileSync(join(seed, "retry.mjs"), start + "  return null\n}\n")
  writeFileSync(join(seed, "retry.test.mjs"), testImports +
    "assert.equal(retryDelay(404, '2', 0, 0), null)\nassert.equal(retryDelay(429, null, 1, 0), 500)\n")
  writeFileSync(join(seed, "README.md"), brief + "\n")
  if (bytes) {
    mkdirSync(join(seed, "fixtures"))
    for (let i = 0; i < files - 4; i++) {
      writeFileSync(join(seed, "fixtures", i + ".json"), JSON.stringify({ id: i, status: 429, body: "x".repeat(960) }))
    }
    writeFileSync(join(seed, "response.bin"), Buffer.alloc(bytes))
  }
  git(seed, "add", ".")
  git(seed, "commit", "-qm", "Start HTTP client")
  git(root, "clone", "-q", "--no-local", seed, workspace)
  const code = join(workspace, "retry.mjs")
  writeFileSync(code, guard + fallback)
  git(workspace, "commit", "-qam", "Retry only throttled and unavailable responses")
  writeFileSync(code, staged + fallback)
  git(workspace, "add", "retry.mjs")
  writeFileSync(code, staged +
    '  const value = typeof retryAfter === "string" ? retryAfter.trim() : ""\n' +
    "  if (/^[0-9]+$/.test(value)) return Math.min(Number(value) * 1000, 30000)\n" + fallback)
  if (bytes) {
    const data = Buffer.alloc(bytes)
    let state = 42
    for (let i = 0; i < bytes; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      data[i] = state >>> 24
    }
    writeFileSync(join(workspace, "response.bin"), data)
  }
  writeFileSync(join(workspace, "date.test.mjs"), testImports +
    "assert.equal(retryDelay(503, 'Thu, 01 Jan 1970 00:00:07 GMT', 0, 2000), 5000)\n")
  writeFileSync(join(workspace, ".env"), "LOCAL_ONLY=1\n")
  return { seed, workspace, file, context, include: ["date.test.mjs"] }
}
