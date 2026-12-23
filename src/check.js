import { readFileSync } from "node:fs"
import { modelProblem } from "./catalogue.js"
import { label, parseRef } from "./router.js"

const validID = id => typeof id === "string" && id.trim().length > 0

function validModel(model) {
  if (!validID(model?.id) || !validID(model.providerID)) return false
  if (model.enabled !== undefined && typeof model.enabled !== "boolean") return false
  const { variants } = model
  return variants === undefined || (Array.isArray(variants) && variants.every(v => validID(v?.id)))
}

function readCatalogue(file) {
  let models
  try {
    models = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    // JSON.parse can include provider settings or credentials in its error.
    throw new Error("Cannot read model catalogue. Check the file path and JSON syntax.")
  }
  if (!Array.isArray(models)) throw new Error("Cannot read model catalogue. Expected a JSON array.")
  const seen = new Set()
  for (const model of models) {
    if (!validModel(model)) throw new Error("Cannot read model catalogue. Invalid model entry.")
    const key = JSON.stringify([model.providerID, model.id])
    if (seen.has(key)) throw new Error("Cannot read model catalogue. Duplicate model entry.")
    seen.add(key)
  }
  return models
}

const count = (n, noun) => n + " " + noun + (n === 1 ? "" : "s")

// The same parser and router as the positional preview have already validated the rules.
export function check(router, options, file) {
  const { models = {}, schedules = {} } = options
  const definitions = [...Object.values(schedules), ...Object.values(models)]
  const windows = definitions.reduce((sum, rule) => sum + (rule.windows?.length ?? 0), 0)
  const sources = router.sources.map(parseRef)
  console.log(`Routing configuration: ${count(sources.length, "rule")}, ${count(windows, "window")}.`)
  if (!sources.length || !router.kinds.length) {
    console.warn("Routing disabled: no model rules or no enabled request kinds.")
  } else if (!router.kinds.includes("primary") && sources.some(source =>
    router.fallbacks(source).some(target => target.providerID !== source.providerID))) {
    console.warn("Cross-provider routing disabled: include primary in kinds to switch providers.")
  }
  if (!file) {
    console.log("Catalogue not checked.")
    return
  }

  // Check every edge, even when today's schedule would never select it.
  const catalogue = readCatalogue(file)
  const refs = new Map(sources.map(source => [label(source), source]))
  for (const source of sources) {
    for (const target of router.fallbacks(source)) refs.set(label(target), target)
  }
  const problems = []
  for (const [name, ref] of refs) {
    const problem = modelProblem(catalogue, ref)
    if (problem) problems.push(problem + ": " + name)
  }
  if (problems.length) throw new Error(problems.join("\n"))
  console.log(`Catalogue checked: ${count(refs.size, "model reference")}.`)
}
