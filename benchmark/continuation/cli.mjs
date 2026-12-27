import { cases } from "./cases.mjs"
import { comparison, print } from "./report.mjs"
import { run } from "./run.mjs"

export function options(args) {
  const json = args.at(-1) === "--json"
  if (json) args = args.slice(0, -1)
  if (!args.length) return { json, live: false, names: Object.keys(cases) }
  const [mode, name, consent] = args
  if (args.length === 3 && mode === "--live" && Object.hasOwn(cases, name) && consent === "--accept-plan-usage")
    return { json, live: true, names: [name] }
  throw Error("Expected [--json] or --live meter|brief --accept-plan-usage [--json]. Live runs use up to three paid Carbon turns.")
}

if (import.meta.main) {
  const { json, live, names } = options(process.argv.slice(2))
  if (live) console.error("Up to three Carbon sessions. Plan usage or provider charges apply, even for failed trials.")
  for (const name of names) {
    const pair = await run(name, live)
    const result = comparison(pair)
    if (json) console.log(JSON.stringify({ ...pair, ...result }))
    else print(pair)
    if (!result.completed) process.exitCode = 1
  }
}
