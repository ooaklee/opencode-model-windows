import { createHistory } from "./history.js"
import { attribution } from "./attribution.js"
import { createRouter, label, sameModel } from "./router.js"
import { formatStats } from "./report.js"
import { localSession, pauseControl } from "./pause.js"
import { installSessionSwitcher, sessionQueue } from "./session.js"
import { chooseRoute, readCatalogue } from "./catalogue.js"
import { readPanel, readStatus } from "./status.js"
import { statusRpc } from "./rpc.js"

const id = "opencode-model-windows"

// Keep the clock local to this plugin instance. OpenCode and other plugins
// always use their own clocks, even in the controlled session smoke test.
const systemClock = () => new Date()
export function createPlugin(now = systemClock, observe) {
  return { id, setup: ctx => setup(ctx, now, observe) }
}

async function setup(ctx, now, observe) {
  const router = createRouter(ctx.options ?? {})
  // Only retain short diagnostic reasons, never prompts or provider errors.
  const skipped = new Map()
  function note(sessionID, reason) {
    if (!sessionID) return
    skipped.delete(sessionID)
    if (reason) skipped.set(sessionID, reason)
    if (skipped.size > 100) skipped.delete(skipped.keys().next().value)
  }

  function warn(sessionID, problem) {
    note(sessionID, problem)
    console.warn("[" + id + "] " + problem + ". Keeping the current selection.")
  }

  // A mixed-provider list is decided at prompt time. Hand only the result
  // to the first matching primary request, never cache a catalogue or prompt.
  const pending = new Map()
  const mutations = sessionQueue()
  const history = createHistory(ctx, router.statistics.enabled)
  const collecting = router.statistics.enabled ? history : undefined
  const steps = collecting || (observe && router.sources.length && router.kinds.includes("primary"))
    ? attribution(ctx, router, observe, collecting)
    : undefined
  const pauses = pauseControl(ctx, now, note, mutations, steps?.paused)

  async function resolve(event) {
    const date = now()
    if (!steps) return routeRequest(event, date)
    const original = event.model
    const time = Date.now()
    await routeRequest(event, date)
    steps.resolved(event, original, time, now === systemClock ? undefined : date)
  }

  async function routeRequest(event, date) {
    const sessionID = event.kind === "primary" ? event.sessionID : undefined
    const decision = pending.get(sessionID)
    pending.delete(sessionID)
    const matching = decision && sameModel(decision.model, event.model)
    if (matching && !decision.eligible) return
    const candidates = [...router.candidates(event.model, date, event.kind)].filter(r => !r.crossesProvider)
    if (!candidates.length || await pauses.active(event.sessionID)) return
    let route
    if (matching) {
      route = candidates.find(r => decision.eligible.has(label(r.target)))
      if (!route) return warn(sessionID, "No available fallback model or variant")
    } else {
      const choice = chooseRoute(await readCatalogue(ctx), candidates)
      if (choice.problem) return warn(sessionID, choice.problem)
      route = choice.route
    }
    const { target, path } = route
    await pauses.whenRunning(event.sessionID, () => {
      note(sessionID)
      // The selected model's variant may not exist on the fallback.
      event.model = { ...target }
      if (router.debug) console.info("[" + id + "] " + event.kind + " " + path.join(" -> "))
    })
  }

  const cleanups = steps ? [steps.dispose] : []
  const dispose = async () => {
    await Promise.all(cleanups.map(stop => stop()))
    await mutations.drain()
    await history.dispose()
  }
  try {
    if (ctx.rpc?.register) {
      const registration = await ctx.rpc.register(statusRpc, {
        async stats({ sessionID }) {
          try {
            if (!sessionID || !await localSession(ctx, sessionID)) return "Session unavailable at this location."
            return formatStats(await history.read())
          } catch {
            return "Routing history unavailable."
          }
        },
        clearStats: history.clear,
        pause(input) {
          return pauses.change("pause", input)
        },
        resume(input) {
          return pauses.change("resume", input)
        },
        async panel(input) {
          try {
            return await readPanel(ctx, router, input.sessionID, now())
          } catch {
            return null
          }
        },
        async status({ sessionID }) {
          try {
            return await readStatus(ctx, router, sessionID, now(), skipped.get(sessionID))
          } catch {
            return "Cannot read session status."
          }
        },
      })
      cleanups.push(() => registration.dispose())
    }
    if (router.sources.length && router.kinds.length) {
      const request = await ctx.session.hook("experimental.model.resolve", resolve)
      cleanups.push(() => request.dispose())
    }
    cleanups.push(await installSessionSwitcher(ctx, router, { now, note, pauses, pending, warn, steps }))
    return dispose
  } catch (error) {
    await dispose()
    throw error
  }
}
