import { createRouter, label, sameModel } from "./router.js"
import { pauseControl } from "./pause.js"
import { installSessionSwitcher, sessionQueue } from "./session.js"
import { chooseRoute, readCatalogue } from "./catalogue.js"
import { readStatus } from "./status.js"
import { statistics } from "./statistics.js"
import { statusRpc } from "./rpc.js"

const id = "opencode-model-windows"

// Keep the clock local to this plugin instance. OpenCode and other plugins
// always use their own clocks, even in the controlled session smoke test.
export function createPlugin(now = () => new Date()) {
  return { id, setup: ctx => setup(ctx, now) }
}

async function setup(ctx, now) {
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
  const pauses = pauseControl(ctx, now, note, mutations)

  const usage = statistics(ctx, router.statistics, now)

  async function resolve(event) {
    const sessionID = event.kind === "primary" ? event.sessionID : undefined
    const date = now()
    const decision = pending.get(sessionID)
    pending.delete(sessionID)
    const matching = decision && sameModel(decision.model, event.model)
    const original = event.model
    await routeRequest(event, sessionID, date, matching ? decision : undefined)
    usage.resolved(event, original, matching ? decision.preferred : undefined)
  }

  async function routeRequest(event, sessionID, date, decision) {
    if (decision && !decision.eligible) return
    const candidates = [...router.candidates(event.model, date, event.kind)].filter(r => !r.crossesProvider)
    if (!candidates.length || await pauses.active(event.sessionID)) return
    let route
    if (decision) {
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

  const cleanups = [usage.dispose]
  const dispose = async () => {
    await Promise.all(cleanups.map(stop => stop()))
    await mutations.drain()
  }
  try {
    if (ctx.rpc?.register) {
      const registration = await ctx.rpc.register(statusRpc, {
        stats: usage.stats,
        clearStats: usage.clearStats,
        pause({ sessionID, spec, selection }) {
          return pauses.change(sessionID, {
            spec, selection,
            onPaused() {
              // The user has opted to hold this model. A switch can already
              // be waiting for the first primary step to resolve.
              const decision = pending.get(sessionID)
              if (decision) delete decision.preferred
              usage.releasePin(sessionID)
            },
          })
        },
        resume({ sessionID }) {
          return pauses.change(sessionID)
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
    cleanups.push(await installSessionSwitcher(ctx, router, { now, note, pauses, pending, warn }))
    return dispose
  } catch (error) {
    await dispose()
    throw error
  }
}
