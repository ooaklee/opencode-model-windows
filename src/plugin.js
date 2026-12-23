import { createRouter, label } from "./router.js"
import { installSessionSwitcher } from "./session.js"

const id = "opencode-model-windows"

// Keep the clock local to this plugin instance. OpenCode and other plugins
// always use their own clocks, even in the controlled session smoke test.
export function createPlugin(now = () => new Date()) {
  return { id, setup: ctx => setup(ctx, now) }
}

async function setup(ctx, now) {
  const router = createRouter(ctx.options ?? {})
  if (!router.sources.length || !router.kinds.length) return

  // Providers finish registering asynchronously. Check only when switching.
  async function canUse(...targets) {
    let catalog
    try {
      catalog = (await ctx.model.list()).data
      if (!Array.isArray(catalog)) throw new Error("Invalid catalogue")
    } catch {
      console.warn("[" + id + "] Cannot read model catalogue. Keeping the current selection.")
      return false
    }
    for (const target of new Set(targets)) {
      const entry = catalog.find(m => m.providerID === target.providerID && m.id === target.id)
      const variant = target.variant
      if (!entry || entry.enabled === false ||
        (variant && variant !== "default" && !entry.variants?.some(v => v.id === variant))) {
        console.warn("[" + id + "] Model or variant unavailable: " + label(target) + ". Keeping the current selection.")
        return false
      }
    }
    return true
  }

  const request = await ctx.session.hook("experimental.model.resolve", async event => {
    const { target, path, crossesProvider } = router.route(event.model, now(), event.kind)
    if (path.length === 1 || crossesProvider || !(await canUse(target))) return
    // Replace the full reference: the selected model's variant may not exist on the fallback.
    event.model = { ...target }
    if (router.debug) console.info("[" + id + "] " + event.kind + " " + path.join(" -> "))
  })
  if (!router.crossProvider || !router.kinds.includes("primary")) return () => request.dispose()

  try {
    const stop = await installSessionSwitcher(ctx, router, canUse, now)
    return async () => { await Promise.all([stop(), request.dispose()]) }
  } catch (error) {
    await request.dispose()
    throw error
  }
}
