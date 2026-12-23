#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { getNodeValue, parseTree, printParseErrorCode } from "jsonc-parser"
import { createRouter, parseRef } from "./router.js"

// Match the parser's last-value behaviour for properties outside the model map.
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
  const models = property(options, "models")
  if (models?.type === "object") {
    const seen = new Map()
    for (const entry of models.children) {
      const { value, offset } = entry.children[0]
      if (seen.has(value)) {
        throw new Error(`Duplicate model key ${JSON.stringify(value)} at ${position(text, seen.get(value))} and ${position(text, offset)}`)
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
  const day = new Date(match[1] + "T00:00:00Z")
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== match[1]) {
    throw new Error("Invalid calendar date " + match[1])
  }
  // A space would select Node's legacy date parser and allow invalid offsets.
  const date = new Date(at.replace(" ", "T"))
  if (!Number.isFinite(+date)) throw new Error("Invalid time or UTC offset")
  return date
}

function preview(file, at, kind = "primary") {
  if (!file) throw new Error("Usage: opencode-model-windows <opencode.jsonc> [ISO timestamp with zone] [kind]")
  const router = createRouter(readOptions(readFileSync(file, "utf8")))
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
