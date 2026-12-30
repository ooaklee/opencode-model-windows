import { createHash } from "node:crypto"
import { localSession } from "./pause.js"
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
// A delayed completion without its start timestamp needs at most seven point
// lookups, independent of the number of sessions or stored steps.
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

  function collect(task, started) {
    if (!enabled || !workspace) return
    return serial(async () => {
      try {
        const range = await maintain()
        return await task(range)
      } catch {
        await markGap(started)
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
      return { key, row }
    }
    if (started === undefined || started <= through || date(started) < range.from) return
    if (!Number.isSafeInteger(started) || started > range.now) throw new Error("Invalid step time")
    return { key: prefix + date(started) + ":" + id }
  }

  function start({ row, serving, scheduled, lastStart }, retryOnly = false) {
    return collect(async range => {
      if (row.workspace && row.workspace !== workspace) throw new Error("Different workspace")
      const saved = await find(row.id, range, retryOnly ? undefined : row.started)
      if (!saved || saved.settled || lastStart < saved.row?.lastStart) return
      if (!Number.isSafeInteger(lastStart) || lastStart > range.now) throw new Error("Invalid dispatch time")
      // A retry after restart can update an existing dispatch, but a bare
      // start event cannot establish a primary step or a new routing decision.
      if (retryOnly) scheduled = scheduled && saved.row.scheduled && saved.row.serving === serving
      if (saved.row && !retryOnly && saved.row.preferred !== row.preferred) scheduled = false
      if (lastStart === saved.row?.lastStart) {
        if (saved.row.serving !== serving) serving = undefined
        scheduled &&= saved.row.scheduled && serving !== undefined
        if (saved.row.serving === serving && saved.row.scheduled === scheduled) return
      }
      const record = { ...group(saved.row ?? row), outcome: "pending", lastStart, scheduled: scheduled === true }
      if (serving !== undefined) {
        if (!model(serving)) throw new Error("Invalid dispatch model")
        record.serving = serving
      }
      try {
        await storage.set(saved.key, record)
      } catch (error) {
        if (!saved.row) throw error
        // A retry that cannot replace the pending row invalidates its old
        // dispatch evidence, including when completion follows a restart.
        await markGap(saved.row.started, row.id)
      }
    }, row.started)
  }

  function finish(id, failed, step) {
    return collect(async range => {
      const saved = await find(id, range)
      if (!saved) return false
      if (saved.settled) return true
      const { key, row } = saved
      // If a retry write failed, never credit an earlier dispatch. A newer
      // persisted attempt also takes precedence over an older in-memory step.
      const lost = date(row.started) + ":gap:" + id
      if (missing.has(lost) || await storage.get(prefix + lost)) {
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
    start, finish, read, clear,
    redispatch: (id, lastStart, serving, scheduled = true) => start({ row: { id }, lastStart, serving, scheduled }, true),
    gap: () => collect(() => markGap()),
    async dispose() {
      clearTimeout(timer)
      await tail
      if (missing.size) await serial(async () => {
        for (const key of [...missing]) await persistGap(key)
      })
    },
  }
}
