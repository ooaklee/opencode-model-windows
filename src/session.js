import { setImmediate } from "node:timers/promises"
import { localEligibility, planSession } from "./catalogue.js"
import { label, sameModel } from "./router.js"

export function busy({ time = {} }) {
  return time.busy !== undefined && (time.idle === undefined || time.busy >= time.idle)
}

// Run independent sessions concurrently. A failed operation must not poison
// the next one for the same session.
export function sessionQueue() {
  const pending = new Map()
  function run(id, task) {
    const result = (pending.get(id) ?? Promise.resolve()).then(task)
    const done = result.catch(() => {}).finally(() => {
      if (pending.get(id) === done) pending.delete(id)
    })
    pending.set(id, done)
    return result
  }
  return { run, drain: () => Promise.all(pending.values()) }
}

// The prompt hook runs before admission. A subsequent prompt can fail, or a user
// can change models between turns, so the live selection always takes precedence.
export async function installSessionSwitcher(ctx, router, { now, note, pauses, pending, warn, steps }) {
  const switching = router.crossProvider && router.sources.length && router.kinds.includes("primary")
  const decisions = sessionQueue()
  const checking = new Set()

  async function clearRecord(key) {
    try {
      await ctx.storage.remove(key)
    } catch {
      // Invalidate the record even if deletion fails. OpenCode 2.2.7
      // requires a non-null value, so use false for an unowned selection.
      await ctx.storage.set(key, false)
    }
  }

  async function rollback(key, saved) {
    if (!saved) return clearRecord(key)
    try {
      await ctx.storage.set(key, saved)
    } catch {
      // Never leave the rejected target recorded as our active fallback.
      await clearRecord(key)
      console.warn("[opencode-model-windows] Could not preserve the previous fallback. Check the session selection.")
    }
  }

  async function apply(sessionID) {
    const key = "session:" + sessionID
    const session = await ctx.session.get({ sessionID })
    note(sessionID)
    if (busy(session)) {
      if (steps) await steps.recover(sessionID)
      return note(sessionID, "Session was busy.")
    }
    // Queued and busy prompts must not displace the active request.
    pending.delete(sessionID)
    const current = session.model
    const saved = await ctx.storage.get(key)
    const renew = steps?.pin(sessionID, saved && sameModel(current, saved.selected) ? saved : undefined)
    if (saved && !sameModel(current, saved.selected)) {
      await clearRecord(key)
      return
    }
    if (!current || await pauses.active(sessionID)) return

    const preferred = saved?.preferred ?? current
    const date = now()
    const { route, problem, local, catalogue } = await planSession(ctx, router, date, current, preferred, { prompt: true })
    function remember(model, choice) {
      const eligible = choice && localEligibility(router, model, catalogue)
      if (choice?.crossesProvider && steps) {
        if (sameModel(current, model)) renew?.(date)
        else steps.pin(sessionID, { preferred, selected: model }, date)
      }
      pending.set(sessionID, { model, eligible })
      if (pending.size > 100) pending.delete(pending.keys().next().value)
    }
    if (problem) {
      warn(sessionID, problem)
      return remember(current, local)
    }
    if (!route) return
    const target = route.crossesProvider ? route.target : preferred
    if (sameModel(current, target)) return remember(current, route)

    // If the switch is rejected, keep this pin for the matching request.
    // Do not try a different candidate after the catalogue decision.
    remember(current)
    // Persist the return route before leaving the current provider. Restoring
    // the original pin needs no new write and can be retried if it fails.
    if (route.crossesProvider) {
      try {
        await ctx.storage.set(key, { preferred, selected: target })
      } catch {
        note(sessionID, "Could not save the preferred model.")
        console.warn("[opencode-model-windows] Could not save the preferred model. Keeping the current selection.")
        return
      }
    }

    let switched = false
    let selectionChanged = false
    try {
      await pauses.whenRunning(sessionID, async () => {
        // The pause lookup can overlap a new response or a manual selection.
        // Check the live session last, immediately before dispatch.
        const latest = await ctx.session.get({ sessionID })
        selectionChanged = !sameModel(current, latest.model)
        if (selectionChanged || busy(latest) || !checking.has(sessionID) || controller.signal.aborted) return
        try {
          await ctx.session.switchModel({ sessionID, model: target })
          switched = true
          remember(target, route)
        } catch {
          note(sessionID, "OpenCode rejected the switch.")
          console.warn("[opencode-model-windows] Could not switch session to " + label(target) + ". Check the session selection.")
        }
      })
    } finally {
      if (selectionChanged || (switched && !route.crossesProvider)) {
        await clearRecord(key)
      } else if (!switched && route.crossesProvider) {
        await rollback(key, saved)
      }
    }
    if (switched && router.debug) console.info("[opencode-model-windows] session " + label(current) + " -> " + label(target))
  }

  // Order selection events and prompt decisions within a session. In particular,
  // process our own model.selected event after the switch has been recorded.
  function serial(sessionID, task) {
    return decisions.run(sessionID, task)
      .catch(() => console.warn("[opencode-model-windows] Cannot access session or routing state. Check the selection."))
  }

  const controller = new AbortController()
  const prompt = switching && await ctx.session.hook("prompt", async ({ sessionID, delivery }) => {
    if (delivery === "queue") {
      if (steps) await steps.recover(sessionID)
      return note(sessionID, "Prompt was queued.")
    }
    // Let already dispatched selection events enter this session's queue first.
    await setImmediate()
    if (controller.signal.aborted) return
    await serial(sessionID, () => {
      checking.add(sessionID)
      return apply(sessionID).finally(() => checking.delete(sessionID))
    })
  })

  // Detect a user switching away and back between prompts, even when the final
  // selection alone looks unchanged. The prompt check also works across restarts.
  async function observe() {
    const types = ["session.deleted"]
    if (switching) types.push("session.model.selected")
    for await (const { type, data } of ctx.event.subscribe({ types, signal: controller.signal })) {
      // Invalidate the decision immediately, even if the user switches back
      // before the lookup returns. Storage cleanup still runs in session order.
      checking.delete(data.sessionID)
      if (type === "session.deleted" || !sameModel(data.model, pending.get(data.sessionID)?.model)) {
        pending.delete(data.sessionID)
      }
      note(data.sessionID)
      const key = "session:" + data.sessionID
      void serial(data.sessionID, async () => {
        if (type === "session.deleted") {
          return Promise.all([ctx.storage.remove(key), pauses.clear(data.sessionID)])
        }
        const saved = await ctx.storage.get(key)
        if (saved && sameModel(data.previous, saved.selected) && !sameModel(data.model, saved.selected)) {
          await clearRecord(key)
        }
      })
    }
  }
  const events = ctx.event?.subscribe && observe().catch(() => {
    if (!controller.signal.aborted) console.warn("[opencode-model-windows] Session events unavailable. Checking at prompt time only.")
  })
  return async () => {
    controller.abort()
    await Promise.all([events, prompt && prompt.dispose()])
    await decisions.drain()
  }
}
