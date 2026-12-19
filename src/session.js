import { setImmediate } from "node:timers/promises"
import { label } from "./router.js"

function sameModel(a, b) {
  return a && b && a.providerID === b.providerID && a.id === b.id &&
    (a.variant ?? "default") === (b.variant ?? "default")
}

function busy({ time }) {
  return time.busy !== undefined && (time.idle === undefined || time.busy >= time.idle)
}

// The prompt hook runs before admission. A subsequent prompt can fail, or a user
// can change models between turns, so the live selection always takes precedence.
export async function installSessionSwitcher(ctx, router, canUse) {
  const pending = new Map()
  const checking = new Set()
  async function apply(sessionID) {
    const key = "session:" + sessionID
    const session = await ctx.session.get({ sessionID })
    if (busy(session)) return
    const current = session.model
    const saved = await ctx.storage.get(key)
    if (saved && !sameModel(current, saved.selected)) {
      await ctx.storage.remove(key)
      return
    }
    if (!current) return

    const preferred = saved?.preferred ?? current
    const route = router.route(preferred, new Date())
    // A route back within the original provider belongs to the request hook.
    const target = route.crossesProvider ? route.target : preferred
    if (sameModel(current, target)) return
    // Restoring a pin can also activate a same-provider fallback. Check both
    // before leaving a working provider, using one snapshot of the catalogue.
    if (!(await canUse(target, route.target))) return

    // The catalogue lookup can overlap a manual selection or a new turn.
    const latest = await ctx.session.get({ sessionID })
    if (!sameModel(current, latest.model)) {
      if (saved) await ctx.storage.remove(key)
      return
    }
    if (busy(latest) || !checking.has(sessionID) || controller.signal.aborted) return
    try {
      await ctx.session.switchModel({ sessionID, model: target })
    } catch {
      console.warn("[opencode-model-windows] Could not switch session to " + label(target) + ". Check the session selection.")
      return
    }

    // Only claim a switch acknowledged by OpenCode. Store neither prompts nor credentials.
    try {
      if (route.crossesProvider) await ctx.storage.set(key, { preferred, selected: target })
      else await ctx.storage.remove(key)
    } catch {
      console.warn("[opencode-model-windows] Session switched, but could not save its state. Check the selection manually.")
    }
    if (router.debug) console.info("[opencode-model-windows] session " + label(current) + " -> " + label(target))
  }

  // Order selection events and prompt decisions within a session. In particular,
  // process our own model.selected event after the switch has been recorded.
  function serial(sessionID, task) {
    const work = (pending.get(sessionID) ?? Promise.resolve())
      .then(task)
      .catch(() => console.warn("[opencode-model-windows] Cannot access session or routing state. Check the selection."))
      .finally(() => {
        if (pending.get(sessionID) === work) pending.delete(sessionID)
      })
    pending.set(sessionID, work)
    return work
  }

  const controller = new AbortController()
  const prompt = await ctx.session.hook("prompt", async ({ sessionID, delivery }) => {
    if (delivery === "queue") return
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
    const types = ["session.model.selected", "session.deleted"]
    for await (const { type, data } of ctx.event.subscribe({ types, signal: controller.signal })) {
      // Invalidate the decision immediately, even if the user switches back
      // before the lookup returns. Storage cleanup still runs in session order.
      checking.delete(data.sessionID)
      const key = "session:" + data.sessionID
      void serial(data.sessionID, async () => {
        if (type === "session.deleted") return ctx.storage.remove(key)
        const saved = await ctx.storage.get(key)
        if (saved && sameModel(data.previous, saved.selected) && !sameModel(data.model, saved.selected)) {
          await ctx.storage.remove(key)
        }
      })
    }
  }
  const events = observe().catch(() => {
    if (!controller.signal.aborted) console.warn("[opencode-model-windows] Session events unavailable. Checking at prompt time only.")
  })
  return async () => {
    controller.abort()
    await Promise.all([events, prompt.dispose()])
    await Promise.all(pending.values())
  }
}
