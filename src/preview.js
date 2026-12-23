#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { getNodeValue, parseTree, printParseErrorCode } from "jsonc-parser"
import { check } from "./check.js"
import { createRouter, label, parseRef } from "./router.js"
import { isCalendarDate } from "./schedule.js"

// Match the parser's last-value behaviour outside model and schedule maps.
function property(node, name) {
  if (node?.type !== "object") return
  return node.children.findLast(prop => prop.children[0].value === name)?.children[1]
}

function position(text, offset) {
  const lines = text.slice(0, offset).split(/\r\n?|\n/)
  return lines.length + ":" + (lines.at(-1).length + 1)
}

function readOptions(text) {
  const errors = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  if (errors.length) throw new Error(printParseErrorCode(errors[0].error) + " at offset " + errors[0].offset)
  const plugins = property(root, "plugins")
  const matches = plugins?.type === "array" ? plugins.children.filter(entry => {
    const spec = property(entry, "package")?.value
    return typeof spec === "string" && /^opencode-model-windows(@.+)?$/.test(basename(spec))
  }) : []
  const options = property(matches[0], "options")
  if (matches.length !== 1 || !options) throw new Error("Expected one opencode-model-windows package with options")

  // Inspect decoded keys before getNodeValue collapses duplicates.
  for (const label of ["model", "schedule"]) {
    const map = property(options, label + "s")
    if (map?.type !== "object") continue
    const seen = new Map()
    for (const entry of map.children) {
      const { value, offset } = entry.children[0]
      if (seen.has(value)) {
        throw new Error(`Duplicate ${label} key ${JSON.stringify(value)} at ${position(text, seen.get(value))} and ${position(text, offset)}`)
      }
      seen.set(value, offset)
    }
  }
  return getNodeValue(options)
}

function previewDate(at) {
  if (at === undefined) return new Date()
  const match = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(at)
  if (!match) throw new Error("Use an ISO timestamp with Z or an offset")
  // Check the written day before the offset can move it across midnight.
  if (!isCalendarDate(match[1])) throw new Error("Invalid calendar date " + match[1])
  // A space would select Node's legacy date parser and allow invalid offsets.
  const date = new Date(at.replace(" ", "T"))
  if (!Number.isFinite(+date)) throw new Error("Invalid time or UTC offset")
  return date
}

function preview(router, models, at, kind = "primary") {
  const date = previewDate(at)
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
    const { fallbacks } = models[name]
    if (fallbacks) console.log("  Configured fallbacks (availability unverified): " + fallbacks.join(", "))
    const next = router.nextChange(ref, date, kind)
    console.log("  Next change: " + (next ? next.at.toISOString() + " -> " + label(next.target) : "none in the next 8 days"))
  }
}

function usage() {
  throw new Error([
    "Usage: opencode-model-windows <opencode.jsonc> [ISO timestamp with zone] [kind]",
    "       opencode-model-windows --check <opencode.jsonc> [--catalogue <models.json>]",
  ].join("\n"))
}

function main(args) {
  const checking = args[0] === "--check"
  const [file, ...rest] = checking ? args.slice(1) : args
  if (!file || file.startsWith("--") || rest.length > 2) usage()
  if (checking) {
    const [flag, path] = rest
    if (rest.length && (flag !== "--catalogue" || !path || path.startsWith("--"))) usage()
  } else if (rest.some(arg => arg.startsWith("--"))) usage()

  const options = readOptions(readFileSync(file, "utf8"))
  const router = createRouter(options)
  if (checking) check(router, options, rest[1])
  else preview(router, options.models, ...rest)
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
