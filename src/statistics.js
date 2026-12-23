import { createHash } from "node:crypto"
import { estimate, formatStatistics } from "./estimate.js"
import { localSession } from "./pause.js"
import { label, parseRef, sameModel } from "./model.js"
import { isCalendarDate } from "./schedule.js"
import { statsPeriods } from "./rpc.js"

const digest = (...ids) => createHash("sha256").update(JSON.stringify(ids)).digest("hex")
const modelRef = ({ providerID, id, variant }) => ({ providerID, id, variant })
const successful = new Set(["stop", "length", "tool-calls"])
const types = [
  "session.step.started", "session.step.ended", "session.step.failed", "session.deleted", "session.moved", "session.model.selected",
  "session.execution.failed", "session.execution.interrupted", "session.execution.succeeded",
]

// Ignore damaged records rather than presenting invalid costs or arbitrary
// storage contents in the terminal. Reset can still remove those keys.
function validRecord(row) {
  const safe = value => typeof value === "string" && value.length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  if (!isCalendarDate(row?.day) || !safe(row.preferred) || !safe(row.serving) ||
      !safe(row.source) || typeof row.currency !== "string" || !/^[A-Z]{3}$/.test(row.currency)) return false
  try {
    const preferred = parseRef(row.preferred)
    const serving = parseRef(row.serving)
    if (label(preferred) !== row.preferred || label(serving) !== row.serving || sameModel(preferred, serving)) return false
  } catch {
    return false
  }
  return row.missing === undefined ? Number.isFinite(row.difference) : ["usage", "prices"].includes(row.missing)
}

// OpenCode stores plugin keys globally. Scope both reporting and deletion
// to one location without writing directories or host IDs into the keys.
export function statistics(ctx, config, now) {
  const { directory, workspaceID } = ctx.location ?? {}
  const prefix = "stats:1:" + digest(directory, workspaceID) + ":"
  const pending = new Map()
  const pins = new Map()
  const controller = new AbortController()
  let incomplete = false
  let unavailable = false
  let tail = Promise.resolve()

  // Only storage operations are serialised. The next request can start
  // before the previous record has reached disk.
  function serial(task) {
    const result = tail.then(task)
    tail = result.catch(() => {})
    return result
  }

  function resolved(event, original, preferred) {
    const { sessionID, model, agent } = event
    if (!config.enabled || !directory || unavailable || !sessionID || event.kind !== "primary") return
    pending.delete(sessionID)
    // A provider switch changes the pin before resolve. Carry that preference
    // through subsequent tool steps in this execution only.
    if (preferred) pins.set(sessionID, { preferred: modelRef(preferred), selected: modelRef(original) })
    const pin = pins.get(sessionID)
    if (pin && !sameModel(original, pin.selected)) pins.delete(sessionID)
    const source = pins.get(sessionID)?.preferred ?? original
    if (sameModel(source, model)) return
    // Other hooks can mutate the model after resolution. Match against
    // the exact selection that this plugin proposed.
    pending.set(sessionID, { source: modelRef(source), target: modelRef(model), agent, resolvedAt: Date.now() })
  }

  function observe({ type, data, created }) {
    const { sessionID, assistantMessageID } = data
    if (type === "session.model.selected") {
      // A manual change ends ownership of the pin for future steps, even
      // when the user reselects the fallback before the next resolution.
      if (!sameModel(pins.get(sessionID)?.selected, data.model)) pins.delete(sessionID)
      return
    }
    if (!type.startsWith("session.step.")) {
      pending.delete(sessionID)
      pins.delete(sessionID)
      return
    }
    const request = pending.get(sessionID)
    if (!request || !assistantMessageID) return
    if (type === "session.step.started") {
      // Use the host dispatch clock, independent of the schedule preview clock.
      // A delayed start from an earlier request cannot own this decision.
      if (data.started < request.resolvedAt) return
      if (!sameModel(request.target, data.model) || request.agent !== data.agent ||
          (request.message && request.message !== assistantMessageID)) {
        pending.delete(sessionID)
        return
      }
      request.message = assistantMessageID
      return
    }
    if (request.message !== assistantMessageID) return
    pending.delete(sessionID)
    if (type !== "session.step.ended" || !successful.has(data.finish)) return
    const id = prefix + digest(sessionID, assistantMessageID)
    const record = {
      day: new Date(created ?? now()).toISOString().slice(0, 10),
      preferred: label(request.source), serving: label(request.target),
      currency: config.currency, source: config.source,
      ...estimate(config, request.source, request.target, data.tokens),
    }
    // The completion key is also the deduplication key. Replayed events
    // cannot add a second record or reprice the first after a restart.
    serial(async () => {
      if (await ctx.storage.get(id) === undefined) await ctx.storage.set(id, record)
    }).catch(() => { incomplete = true })
  }

  async function listen() {
    try {
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        try {
          observe(event)
        } catch {
          incomplete = true
        }
      }
    } catch {
      // Aborting the stream on disposal may reject the iterator.
    } finally {
      if (!controller.signal.aborted) unavailable = true
      pending.clear()
      pins.clear()
    }
  }
  const events = config.enabled && directory && listen()

  async function* entries() {
    let after
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      let previous = after
      for (const entry of page.entries) {
        if (!entry.key.startsWith(prefix) || (previous && entry.key <= previous)) throw new Error("Unexpected statistics key")
        previous = entry.key
        yield entry
      }
      if (page.next && (!page.next.startsWith(prefix) || page.next < previous || page.next <= after)) {
        throw new Error("Invalid statistics cursor")
      }
      after = page.next
    } while (after)
  }

  async function stats({ sessionID, period }) {
    try {
      if (!statsPeriods.includes(period)) return "Unknown reporting period."
      if (!directory || !await localSession(ctx, sessionID)) return "Session unavailable at this location."
      return await serial(async () => {
        const today = now().toISOString().slice(0, 10)
        const days = { today: 1, "7d": 7, "30d": 30 }[period]
        const from = days ? new Date(Date.parse(today) - (days - 1) * 86400000).toISOString().slice(0, 10) : ""
        const records = []
        let damaged = false
        for await (const { value } of entries()) {
          if (!validRecord(value)) {
            damaged = true
            continue
          }
          if (!days || (value.day >= from && value.day <= today)) records.push(value)
        }
        const notes = []
        if (!config.enabled) notes.push("Collection disabled. Showing previously saved statistics.")
        if (unavailable) notes.push("Collection unavailable. Reload OpenCode to reconnect.")
        if (incomplete || damaged) notes.push("Some statistics could not be recorded. Totals may be incomplete.")
        return [...notes, formatStatistics(records, period)].join("\n")
      })
    } catch {
      return "Cannot read local routing statistics."
    }
  }

  async function clearStats({ sessionID }) {
    try {
      if (!directory || !await localSession(ctx, sessionID)) return "Session unavailable at this location."
      // Discard in-flight observations. Later tool steps still need the
      // active execution's preferred model until it ends or the user switches.
      pending.clear()
      return await serial(async () => {
        for await (const { key } of entries()) await ctx.storage.remove(key)
        incomplete = false
        return "Routing statistics cleared for this location."
      })
    } catch {
      return "Could not clear all routing statistics. Try again."
    }
  }

  return {
    resolved, stats, clearStats,
    releasePin: sessionID => pins.delete(sessionID),
    async dispose() {
      controller.abort()
      await events
      await tail
    },
  }
}
