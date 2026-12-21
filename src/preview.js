#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { parse, printParseErrorCode } from "jsonc-parser"
import { createRouter, parseRef } from "./router.js"

function preview(file, at, kind = "primary") {
  if (!file) throw new Error("Usage: opencode-model-windows <opencode.jsonc> [ISO timestamp with zone] [kind]")
  const errors = []
  const config = parse(readFileSync(file, "utf8"), errors, { allowTrailingComma: true })
  if (errors.length) throw new Error(printParseErrorCode(errors[0].error) + " at offset " + errors[0].offset)
  const match = config?.plugins?.filter(entry => {
    if (typeof entry?.package !== "string") return false
    return /^opencode-model-windows(@.+)?$/.test(basename(entry.package))
  })
  if (!Array.isArray(match) || match.length !== 1) throw new Error("Expected one opencode-model-windows package with options")
  const router = createRouter(match[0].options)
  const date = at === undefined ? new Date() : new Date(at)
  if (!Number.isFinite(+date) || (at && !/(Z|[+-]\d\d:\d\d)$/i.test(at))) throw new Error("Use an ISO timestamp with Z or an offset")
  if (!router.kinds.includes(kind)) throw new Error("Routing disabled for " + kind)
  if (!router.sources.length) throw new Error("No model schedules configured")
  console.log("Schedule preview at " + date.toISOString() + " (" + kind + ", catalogue not checked)")
  if (router.crossProvider) {
    if (kind === "primary") {
      console.log("Provider switches apply on the next non-queued user prompt in an idle session with a pinned model.")
      console.log("When the preferred model is available again, the next eligible prompt restores the original selection.")
      console.log("Changing the model or variant manually cancels restoration.")
    } else {
      console.log("Only primary user prompts can switch providers.")
    }
  }
  for (const name of router.sources) {
    const ref = parseRef(name)
    const { path } = router.route(ref, date, kind)
    console.log(path.join(" -> ") + (path.length === 1 ? " (unchanged)" : ""))
    // Walk real UTC minutes, so local gaps and repeated hours behave exactly like the hook.
    // This bounded lookahead is used by the offline preview only.
    const next = new Date(Math.floor(+date / 60000) * 60000)
    let change
    for (let i = 0; i < 8 * 1440; i++) {
      next.setTime(+next + 60000)
      const future = router.route(ref, next, kind)
      if (future.path.at(-1) !== path.at(-1)) {
        change = next.toISOString() + " -> " + future.path.at(-1)
        break
      }
    }
    console.log("  Next change: " + (change ?? "none in the next 8 days"))
  }
}
try {
  preview(...process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
