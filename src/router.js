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

export function sameModel(a, b) {
  return a && b && a.providerID === b.providerID && a.id === b.id &&
    (a.variant ?? "default") === (b.variant ?? "default")
}

function compileSchedules(schedules = {}) {
  if (!schedules || typeof schedules !== "object" || Array.isArray(schedules)) {
    throw new Error("schedules must be an object")
  }
  const compiled = new Map()
  for (const [name, definition] of Object.entries(schedules)) {
    if (!name.trim()) throw new Error("Schedule name must not be blank")
    try {
      if (definition && (Object.hasOwn(definition, "fallback") || Object.hasOwn(definition, "fallbacks"))) {
        throw new Error("Set fallback or fallbacks on the model rule")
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
  fields(rule, ["schedule", "fallback", "fallbacks"], "named rule")
  const { schedule } = rule
  if (typeof schedule !== "string" || !schedule.trim()) throw new Error("Expected a schedule name")
  const available = schedules.get(schedule)
  if (!available) throw new Error("Unknown schedule " + JSON.stringify(schedule))
  return available
}

export function createRouter(options) {
  fields(options, ["models", "schedules", "kinds", "debug", "crossProvider", "statistics"], "options")
  const { models = {}, kinds: enabled = ["primary", "compaction"], debug = false, crossProvider = false } = options
  const statistics = options.statistics ?? { enabled: false }
  if (options.statistics !== undefined) fields(options.statistics, ["enabled"], "statistics")
  if (typeof statistics.enabled !== "boolean") throw new Error("statistics.enabled must be boolean")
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
      if (Object.hasOwn(rule, "fallback") === Object.hasOwn(rule, "fallbacks")) {
        throw new Error("Specify exactly one of fallback or fallbacks")
      }
      const refs = Object.hasOwn(rule, "fallback") ? [rule.fallback] : rule.fallbacks
      if (!Array.isArray(refs) || !refs.length) throw new Error("fallbacks must be a non-empty array")
      const fallbacks = refs.map(parseRef)
      if (!crossProvider && fallbacks.some(ref => ref.providerID !== source.providerID)) {
        throw new Error("Fallback must use the same OpenCode provider unless options.crossProvider is true")
      }
      rules.set(name, { available, fallbacks, schedule: rule.schedule })
    } catch (error) {
      throw new Error(name + ": " + error.message, { cause: error })
    }
  }

  // Count edges along a path, never siblings. Validate even branches that
  // today's schedule or catalogue would skip.
  const checked = new Map()
  function validate(name, path) {
    const rule = rules.get(name)
    if (!rule) return
    if (path.includes(name)) throw new Error("Fallback cycle from " + path[0] + " at " + name)
    if (path.length === limit) throw new Error(path[0] + " exceeds the three-hop fallback limit")
    // A shared subtree already checked at this depth or deeper is safe.
    if (checked.get(name) >= path.length) return
    const next = [...path, name]
    for (const target of rule.fallbacks) validate(key(target), next)
    checked.set(name, path.length)
  }
  for (const name of rules.keys()) validate(name, [])

  function fallbacks(source) {
    return rules.get(key(source))?.fallbacks ?? []
  }

  // A scheduled-away model is a waypoint. Only the terminal model and
  // variant would receive the request, so only those need a catalogue match.
  function* candidates(source, date, kind = "primary") {
    if (!enabled.includes(kind)) return
    const visited = new Set()
    function* visit(target, path, crossesProvider) {
      // Shared branches need only their earliest position in each provider mode.
      const id = (crossesProvider ? "cross:" : "local:") + label(target)
      if (visited.has(id)) return
      visited.add(id)
      const rule = rules.get(key(target))
      if (!rule || rule.available(date)) {
        if (path.length > 1) yield { target, path, crossesProvider }
        return
      }
      for (const next of rule.fallbacks) {
        const cross = crossesProvider || next.providerID !== target.providerID
        if (cross && kind !== "primary") continue
        yield* visit(next, [...path, label(next)], cross)
      }
    }
    yield* visit(source, [label(source)], false)
  }

  function route(source, date, kind = "primary") {
    return candidates(source, date, kind).next().value ??
      { target: source, path: [label(source)], crossesProvider: false }
  }
  function describe(source, date, options) {
    const rule = rules.get(key(source))
    if (rule) return { name: rule.schedule, ...rule.available.describe(date, options) }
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
  return { route, candidates, fallbacks, describe, nextChange, debug, crossProvider, statistics, kinds: enabled, sources: [...rules.keys()] }
}
