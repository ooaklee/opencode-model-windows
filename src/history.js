import { createHash } from "node:crypto"
import { localSession } from "./pause.js"
import { parseRef } from "./router.js"
import { sessionQueue } from "./session.js"

const day = 86_400_000
const date = time => new Date(time).toISOString().slice(0, 10)
const writes = sessionQueue()
const hash = /^[a-f0-9]{64}$/
const safe = text => typeof text === "string" && text.length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]|:\/\//u.test(text)
const model = text => safe(text) && /^[^/#\s]+(?:\/[^/#\s]+)+$/u.test(text)

export function workspaceKey({ directory, workspaceID } = {}) {
  if (directory) return createHash("sha256").update(JSON.stringify([directory, workspaceID])).digest("hex")
}

// Project only the fields needed to group a step. Never serialise a host event
// or return arbitrary storage contents to the terminal.
function group(row) {
  if (!model(row.preferred) || !safe(row.timezone) ||
      [row.schedule, row.window].some(value => value !== undefined && !safe(value)) ||
      (row.days !== undefined && (!Array.isArray(row.days) ||
        !row.days.every(d => typeof d === "string" && /^(mon|tue|wed|thu|fri|sat|sun)$/.test(d))))) {
    throw new Error("Invalid routing group")
  }
  const fields = { started: row.started, preferred: row.preferred, timezone: row.timezone }
  if (row.schedule) fields.schedule = row.schedule
  if (row.window) fields.window = row.window
  if (row.days) fields.days = [...row.days]
  if (row.mode === "allow") fields.mode = "allow"
  if (row.excluded) fields.excluded = true
  return fields
}

function outcome(row) {
  if (!["pending", "served", "failed", "unknown"].includes(row.outcome)) throw new Error("Invalid step outcome")
  const result = { ...group(row), outcome: row.outcome, scheduled: false }
  if (row.outcome === "served") {
    if (!model(row.serving)) throw new Error("Invalid serving model")
    result.serving = row.serving
    result.scheduled = row.scheduled === true && row.serving !== row.preferred
  }
  return result
}

// Keys are ordered by UTC start day. Expiry stops at the first retained day.
// Finding a step and checking its dispatch evidence each take at most seven
// daily lookups, independent of the number of sessions or stored steps.
export function createHistory(ctx, enabled) {
  const { storage } = ctx
  const workspace = workspaceKey(ctx.location)
  const root = "history:1:" + workspace + ":"
  const prefix = root + "day:"
  const marker = root + "clear"
  const missing = new Set()
  let cleaned
  let timer
  let tail = Promise.resolve()

  function serial(task) {
    const result = writes.run(root, task)
    tail = result.catch(() => {})
    return result
  }

  async function* entries() {
    let after
    for (;;) {
      const page = await storage.scan({ prefix, after, limit: 100 })
      let last = after
      for (const entry of page.entries) {
        if (!entry.key.startsWith(prefix) || (last && entry.key <= last)) throw new Error("Invalid history key")
        last = entry.key
        yield entry
      }
      if (page.next === undefined) return
      if (!last || last === after || page.next !== last) throw new Error("Invalid history cursor")
      after = last
    }
  }

  function period() {
    const now = Date.now()
    return { now, from: date(now - 6 * day), to: date(now) }
  }

  async function prune({ from, to }) {
    if (cleaned === to) return
    for await (const { key } of entries()) {
      if (key >= prefix + from) break
      await storage.remove(key)
    }
    for (const key of missing) if (key < from) missing.delete(key)
    cleaned = to
  }

  async function markGap(at = Date.now(), id) {
    const { now, from, to } = period()
    const when = date(Number.isSafeInteger(at) && at >= 0 && at <= now ? at : now)
    if (when < from || when > to) return
    await persistGap(when + ":gap" + (id ? ":" + id : ""))
  }

  async function persistGap(key) {
    missing.add(key)
    try {
      await storage.set(prefix + key, true)
      missing.delete(key)
    } catch {
      // Retry on the next operation if storage is temporarily unavailable.
    }
  }

  async function maintain() {
    const range = period()
    await prune(range)
    for (const key of [...missing]) await persistGap(key)
    return range
  }

  function collect(task, started, dispatchID) {
    if (!enabled || !workspace) return
    return serial(async () => {
      try {
        const range = await maintain()
        return await task(range)
      } catch {
        await markGap(started, hash.test(dispatchID) ? dispatchID : undefined)
        return false
      }
    })
  }

  async function cutoff() {
    const value = await storage.get(marker)
    if (value === undefined) return { through: -1 }
    if (!Number.isSafeInteger(value?.through) || value.through < 0 || value.through > Date.now()) {
      throw new Error("Invalid clear marker")
    }
    return value
  }

  async function find(id, range, started) {
    if (!hash.test(id)) throw new Error("Invalid history identity")
    const through = (await cutoff()).through
    for (let i = 0; i < 7; i++) {
      const when = date(range.now - i * day)
      const key = prefix + when + ":" + id
      const row = await storage.get(key)
      if (row === undefined) continue
      if (row === false) return { settled: true }
      if (!Number.isSafeInteger(row?.started) || row.started > range.now || date(row.started) !== when) {
        throw new Error("Invalid history date")
      }
      if (row.started <= through || row.outcome !== "pending") return { settled: true }
      if (!Number.isSafeInteger(row.lastStart) || row.lastStart < row.started || row.lastStart > range.now) {
        await markGap(row.started, id)
        return { key, row: { ...row, lastStart: row.started, serving: undefined, scheduled: false } }
      }
      return { key, row }
    }
    if (started === undefined || started <= through || date(started) < range.from) return
    if (!Number.isSafeInteger(started) || started > range.now) throw new Error("Invalid step time")
    return { key: prefix + date(started) + ":" + id }
  }

  function pending(id, row) {
    return {
      row: { id, workspace, ...group(row) },
      serving: row.serving, scheduled: row.scheduled === true && row.variant !== undefined, lastStart: row.lastStart,
      target: row.scheduled && row.serving ? { ...parseRef(row.serving), variant: row.variant } : undefined,
      // The resolver queue starts empty after restart. Only the intent to
      // retry survives, never a sequence number from a previous process.
      retryAfter: row.retry === true ? 0 : undefined,
    }
  }

  function retry(id) {
    return collect(async range => {
      const saved = await find(id, range)
      if (!saved?.row) return
      if (saved.row.retry !== true) await storage.set(saved.key, { ...saved.row, retry: true })
      // A fresh retry can match its own decision even after another restart.
      // Keep the gap for completion. A later failed dispatch resets it to true.
      const gap = await latestDispatchGap(id, saved.row, range)
      if (gap && !gap.retried) {
        await storage.set(prefix + gap.key, "retried")
        missing.delete(gap.key)
      }
      return pending(id, saved.row)
    }, undefined, id)
  }

  // Check identity before consuming a resolver decision. Keep the lookup,
  // synchronous match and write in the same queue as clear and completion.
  function dispatch(id, started, match, firstStart = started) {
    return collect(async range => {
      const saved = await find(id, range, firstStart)
      if (!saved || saved.settled || started < saved.row?.lastStart) return
      const prior = saved.row
      const restored = prior && pending(id, prior)
      // A failed write can leave a spent flag in the pending record.
      if (prior?.retry) {
        const gap = await latestDispatchGap(id, prior, range)
        if (gap && !gap.retried) restored.retryAfter = undefined
      }
      const step = match(restored)
      if (!step) return
      let { row, serving, scheduled, lastStart } = step
      if (row.workspace && row.workspace !== workspace) throw new Error("Different workspace")
      if (!Number.isSafeInteger(lastStart) || lastStart > range.now) throw new Error("Invalid dispatch time")
      if (prior && prior.preferred !== row.preferred) scheduled = false
      if (lastStart === prior?.lastStart) {
        if (prior.serving !== serving) serving = undefined
        scheduled &&= prior.scheduled && serving !== undefined
        if (prior.serving === serving && prior.scheduled === scheduled) return
      }
      const record = { ...group(prior ?? row), outcome: "pending", lastStart, scheduled: scheduled === true }
      if (serving !== undefined) {
        if (!model(serving)) throw new Error("Invalid dispatch model")
        record.serving = serving
        // Only the exact scheduled variant can keep credit on a later retry.
        // Completed records still group by provider and model alone.
        if (record.scheduled) record.variant = step.target?.variant ?? "default"
      }
      await storage.set(saved.key, record)
    }, started, id)
  }

  // A failed lookup may have hidden the original UTC start day. A marker
  // on the retry day must also invalidate a dispatch from an earlier day.
  async function latestDispatchGap(id, row, range) {
    const first = date(row.started)
    for (let i = 0; i < 7; i++) {
      const when = date(range.now - i * day)
      if (when < first) break
      const key = when + ":gap:" + id
      const value = missing.has(key) || await storage.get(prefix + key)
      if (value) return { key, retried: value === "retried" }
    }
  }

  function finish(id, failed, step) {
    return collect(async range => {
      const saved = await find(id, range, step?.row.started)
      if (!saved) return false
      if (saved.settled) return true
      const { key, row } = saved
      if (!row) {
        // find returned a writable key, so this known step was neither
        // cleared nor expired. Its pending evidence has gone missing.
        await markGap(step.row.started)
        return true
      }
      if (!failed && (row.retry || step?.retryAfter !== undefined)) {
        // The earlier attempt cannot confirm a retry whose start was lost.
        await markGap(row.started)
        delete row.serving
      } else if (await latestDispatchGap(id, row, range)) {
        delete row.serving
      } else if (step && step.lastStart >= row.lastStart && step.serving !== row.serving) {
        delete row.serving
        await markGap(row.started)
      }
      const result = failed ? "failed" : row.serving ? "served" : "unknown"
      await storage.set(key, outcome({ ...row, outcome: result }))
      return true
    }, step?.row.started)
  }

  function read() {
    return serial(async () => {
      const range = period()
      const base = { enabled, from: range.from, to: range.to }
      if (!workspace || workspace !== workspaceKey(ctx.location)) return { ...base, unavailable: true }
      try {
        await maintain()
        const { through, unfinished } = await cutoff()
        const rows = []
        let incomplete = Boolean(unfinished || missing.size)
        for await (const { key, value } of entries()) {
          const [when, id, extra] = key.slice(prefix.length).split(":")
          if (when < range.from || value === false) continue
          if (id === "gap") {
            incomplete = true
            continue
          }
          if (extra !== undefined || when > range.to || !hash.test(id) || !Number.isSafeInteger(value?.started) ||
              value.started > range.now || date(value.started) !== when) {
            incomplete = true
            continue
          }
          if (value.started <= through) continue
          try {
            rows.push({ id, workspace, ...outcome(value) })
          } catch {
            incomplete = true
          }
        }
        return { ...base, rows, incomplete, unavailable: false }
      } catch {
        // A failed read alone does not mean any steps were lost.
        return { ...base, unavailable: true }
      }
    })
  }

  async function clear({ sessionID, confirmed }) {
    if (confirmed !== true) return "Confirm before clearing routing history."
    return serial(async () => {
      try {
        if (!workspace || !sessionID || !await localSession(ctx, sessionID) || workspaceKey(ctx.location) !== workspace) {
          return "Session unavailable at this location."
        }
        // Commit the boundary before removing anything. Late completions
        // cannot recreate an old row even if the process stops mid-clear.
        const through = Date.now()
        await storage.set(marker, { through, unfinished: true })
        for await (const { key, value } of entries()) {
          // A retry can reuse the assistant ID with a new timestamp. Keep
          // only a boolean at its hashed key until the original day expires.
          if (value === false) continue
          if (value?.outcome === "pending") await storage.set(key, false)
          else await storage.remove(key)
        }
        await storage.set(marker, { through })
        missing.clear()
        return "Routing history cleared for this workspace."
      } catch {
        return "Could not clear all routing history. Try again."
      }
    })
  }

  function sweep() {
    serial(async () => {
      try {
        await maintain()
      } catch {
        if (enabled) await markGap()
      }
    })
    timer = setTimeout(sweep, day - Date.now() % day)
    timer.unref?.()
  }
  if (workspace && storage?.scan) sweep()

  return {
    dispatch, retry, finish, read, clear,
    start: step => dispatch(step.row.id, step.lastStart, () => step, step.row.started),
    gap: (at, id) => collect(() => markGap(at, id), at, id),
    async dispose() {
      clearTimeout(timer)
      await tail
      if (missing.size) await serial(async () => {
        for (const key of [...missing]) await persistGap(key)
      })
    },
  }
}
