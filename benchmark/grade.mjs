import { pathToFileURL } from "node:url"
import { join } from "node:path"
import { realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"

const cases = [
  [200, "1", 0, null], [500, "1", 0, null], [429, "1", -1, null], [503, "1", 4, null],
  [429, "1", 0.5, null], [503, "1", "1", null], [429, null, 0, 250], [503, "", 3, 2000],
  [429, "0", 1, 0], [503, " 0004 ", 2, 4000], [429, "9".repeat(400), 3, 30000],
  [503, "1.5", 2, 1000], [429, "-1", 1, 500], [503, "+2", 0, 250], [429, 3, 2, 1000],
  [503, " Thu, 01 Jan 1970 00:00:12 GMT ", 0, 9500],
  [429, "Thu, 01 Jan 1970 00:00:02 GMT", 1, 0],
  [503, "Thu, 01 Jan 1970 00:04:00 GMT", 3, 30000],
  [429, "Fri, 01 Jan 1970 00:00:12 GMT", 2, 1000],
  [503, "1970-01-01T00:00:12Z", 1, 500],
]

export function grade(dir) {
  const file = join(realpathSync(dir), "retry.mjs")
  const input = cases.map(([status, value, attempt]) => [status, value, attempt, 2500])
  const run = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=" + file, "--input-type=module", "-e",
    "import { retryDelay } from " + JSON.stringify(pathToFileURL(file).href) + ";\n" +
    "for (const args of " + JSON.stringify(input) + ") { const v = retryDelay(...args); console.log(String(v) + ':' + typeof v) }",
  ], { cwd: dir, env: {}, encoding: "utf8", timeout: 5000 })
  const results = run.stdout?.trim().split("\n") ?? []
  const valid = run.status === 0 && results.length === cases.length
  const failed = cases.flatMap(([, , , value], i) =>
    valid && results[i] === value + ":" + typeof value ? [] : [i + 1])
  return { passed: cases.length - failed.length, total: cases.length, failed, valid }
}
