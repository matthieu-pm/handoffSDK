import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"

mkdirSync("dist", { recursive: true })
execFileSync(
  "blood",
  [
    "build",
    "handoff",
    "--target",
    "wasm32-unknown-unknown",
    "--emit",
    "cdylib",
    "-o",
    "dist/handoff.wasm",
  ],
  {
    env: { ...process.env, BLOOD_WASM_LD: resolve("scripts/wasm-ld") },
    stdio: "inherit",
  },
)
chmodSync("dist/cli.js", 0o755)
