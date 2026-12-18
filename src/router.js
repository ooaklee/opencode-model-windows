import { compileSchedule, fields } from "./schedule.js"

const kinds = ["primary", "compaction", "title", "generate"]
const limit = 3

export function parseRef(value) {
  if (typeof value !== "string" || !/^[^/#\s]+(?:\/[^/#\s]+)+(?:#[^/#\s]+)?$/u.test(value)) {
    throw new Error("Expected provider/model or provider/model#variant")
  }
  const [path, variant] = value.split("#")
  const slash = path.indexOf("/")
  return { providerID: path.slice(0, slash), id: path.slice(slash + 1), ...(variant && { variant }) }
}

export const key = ref => ref.providerID + "/" + ref.id
export const label = ref => key(ref) + (ref.variant ? "#" + ref.variant : "")

export function createRouter(options) {
  fields(options, ["models", "kinds", "debug"], "options")
  const { models = {}, kinds: enabled = ["primary", "compaction"], debug = false } = options
  if (typeof debug !== "boolean") throw new Error("debug must be boolean")
  if (!Array.isArray(enabled) || enabled.some(kind => !kinds.includes(kind))) {
    throw new Error("kinds must be an array of primary, compaction, title or generate")
  }
  if (!models || typeof models !== "object" || Array.isArray(models)) throw new Error("models must be an object")
  const rules = new Map()
  for (const [name, rule] of Object.entries(models)) {
    try {
      const source = parseRef(name)
      if (source.variant) throw new Error("Use a model key without a variant")
      const available = compileSchedule(rule)
      const fallback = parseRef(rule.fallback)
      if (fallback.providerID !== source.providerID) throw new Error("Fallback must use the same OpenCode provider")
      rules.set(name, { available, fallback })
    } catch (error) {
      throw new Error(name + ": " + error.message, { cause: error })
    }
  }
  for (const start of rules.keys()) {
    const seen = new Set()
    let name = start
    while (rules.has(name)) {
      if (seen.has(name)) throw new Error("Fallback cycle from " + start + " at " + name)
      if (seen.size === limit) throw new Error(start + " exceeds the three-hop fallback limit")
      seen.add(name)
      name = key(rules.get(name).fallback)
    }
  }
  function route(source, date, kind = "primary") {
    let target = source
    const path = [label(source)]
    if (enabled.includes(kind)) {
      let rule = rules.get(key(target))
      while (rule && !rule.available(date)) {
        target = rule.fallback
        path.push(label(target))
        rule = rules.get(key(target))
      }
    }
    return { target, path }
  }
  return { route, debug, kinds: enabled, sources: [...rules.keys()] }
}
