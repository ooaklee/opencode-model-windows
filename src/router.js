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

function compileSchedules(schedules = {}) {
  if (!schedules || typeof schedules !== "object" || Array.isArray(schedules)) {
    throw new Error("schedules must be an object")
  }
  const compiled = new Map()
  for (const [name, definition] of Object.entries(schedules)) {
    if (!name.trim()) throw new Error("Schedule name must not be blank")
    try {
      if (definition && Object.hasOwn(definition, "fallback")) {
        throw new Error("Set fallback on the model rule")
      }
      compiled.set(name, compileSchedule(definition))
    } catch (error) {
      throw new Error(`Schedule ${JSON.stringify(name)}: ${error.message}`, { cause: error })
    }
  }
  return compiled
}

function availabilityFor(rule, schedules) {
  if (!rule || !Object.hasOwn(rule, "schedule")) return compileSchedule(rule)
  fields(rule, ["schedule", "fallback"], "named rule")
  const { schedule } = rule
  if (typeof schedule !== "string" || !schedule.trim()) throw new Error("Expected a schedule name")
  const available = schedules.get(schedule)
  if (!available) throw new Error("Unknown schedule " + JSON.stringify(schedule))
  return available
}

export function createRouter(options) {
  fields(options, ["models", "schedules", "kinds", "debug", "crossProvider"], "options")
  const { models = {}, kinds: enabled = ["primary", "compaction"], debug = false, crossProvider = false } = options
  if (typeof debug !== "boolean") throw new Error("debug must be boolean")
  if (typeof crossProvider !== "boolean") throw new Error("crossProvider must be boolean")
  if (!Array.isArray(enabled) || enabled.some(kind => !kinds.includes(kind))) {
    throw new Error("kinds must be an array of primary, compaction, title or generate")
  }
  if (!models || typeof models !== "object" || Array.isArray(models)) throw new Error("models must be an object")
  const schedules = compileSchedules(options.schedules)
  const rules = new Map()
  for (const [name, rule] of Object.entries(models)) {
    try {
      const source = parseRef(name)
      if (source.variant) throw new Error("Use a model key without a variant")
      const available = availabilityFor(rule, schedules)
      const fallback = parseRef(rule.fallback)
      if (!crossProvider && fallback.providerID !== source.providerID) {
        throw new Error("Fallback must use the same OpenCode provider unless options.crossProvider is true")
      }
      rules.set(name, { available, fallback, schedule: rule.schedule })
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
    let crossesProvider = false
    const path = [label(source)]
    if (enabled.includes(kind)) {
      let rule = rules.get(key(target))
      while (rule && !rule.available(date)) {
        if (rule.fallback.providerID !== target.providerID) {
          // Never apply a partial chain to a title, compaction or generation request.
          if (kind !== "primary") return { target: source, path: [label(source)], crossesProvider: false }
          crossesProvider = true
        }
        target = rule.fallback
        path.push(label(target))
        rule = rules.get(key(target))
      }
    }
    return { target, path, crossesProvider }
  }
  function describe(source, date) {
    const rule = rules.get(key(source))
    if (rule) return { name: rule.schedule, ...rule.available.describe(date) }
  }
  function nextChange(source, date, kind = "primary") {
    if (!enabled.includes(kind) || !rules.has(key(source))) return
    const current = route(source, date, kind).path.at(-1)
    // Walk real UTC minutes so gaps and repeated local hours match the request hook.
    const at = new Date(Math.floor(+date / 60000) * 60000)
    for (let i = 0; i < 8 * 1440; i++) {
      at.setTime(+at + 60000)
      const future = route(source, at, kind)
      if (future.path.at(-1) !== current) return { at, target: future.target }
    }
  }
  return { route, describe, nextChange, debug, crossProvider, kinds: enabled, sources: [...rules.keys()] }
}
