import { createRouter, label } from "./router.js"
import { installSessionSwitcher } from "./session.js"
import { catalogueProblem } from "./catalogue.js"
import { readStatus } from "./status.js"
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

  async function canUse(sessionID, ...targets) {
    const problem = await catalogueProblem(ctx, ...targets)
    if (!problem) return true
    note(sessionID, problem)
    console.warn("[" + id + "] " + problem + ". Keeping the current selection.")
    return false
  }

  async function resolve(event) {
    const { target, path, crossesProvider } = router.route(event.model, now(), event.kind)
    if (path.length === 1 || crossesProvider) return
    const sessionID = event.kind === "primary" ? event.sessionID : undefined
    if (!(await canUse(sessionID, target))) return
    note(sessionID)
    // Replace the full reference: the selected model's variant may not exist on the fallback.
    event.model = { ...target }
    if (router.debug) console.info("[" + id + "] " + event.kind + " " + path.join(" -> "))
  }

  const cleanups = []
  const dispose = async () => { await Promise.all(cleanups.map(stop => stop())) }
  try {
    if (ctx.rpc?.register) {
      const registration = await ctx.rpc.register(statusRpc, {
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
      if (router.crossProvider && router.kinds.includes("primary")) {
        cleanups.push(await installSessionSwitcher(ctx, router, canUse, now, note))
      }
    }
    return dispose
  } catch (error) {
    await dispose()
    throw error
  }
}
