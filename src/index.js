import { createRouter, label } from "./router.js"
import { installSessionSwitcher } from "./session.js"

const id = "opencode-model-windows"
export default {
  id,
  async setup(ctx) {
    const router = createRouter(ctx.options ?? {})
    if (!router.sources.length || !router.kinds.length) return

    // Providers finish registering asynchronously. Check only when switching.
    async function canUse(target) {
      let entry
      try {
        const catalog = (await ctx.model.list()).data
        entry = catalog.find(m => m.providerID === target.providerID && m.id === target.id)
      } catch {
        console.warn("[" + id + "] Cannot read model catalogue. Keeping the current selection.")
        return false
      }
      if (!entry || entry.enabled === false ||
        (target.variant && target.variant !== "default" && !entry.variants?.some(v => v.id === target.variant))) {
        console.warn("[" + id + "] Model or variant unavailable: " + label(target) + ". Keeping the current selection.")
        return false
      }
      return true
    }

    const request = await ctx.session.hook("experimental.model.resolve", async event => {
      const { target, path, crossesProvider } = router.route(event.model, new Date(), event.kind)
      if (path.length === 1 || crossesProvider || !await canUse(target)) return
      // Replace the full reference: the selected model's variant may not exist on the fallback.
      event.model = { ...target }
      if (router.debug) console.info("[" + id + "] " + event.kind + " " + path.join(" -> "))
    })
    if (!router.crossProvider || !router.kinds.includes("primary")) return () => request.dispose()

    try {
      const stop = await installSessionSwitcher(ctx, router, canUse)
      return async () => { await Promise.all([stop(), request.dispose()]) }
    } catch (error) {
      await request.dispose()
      throw error
    }
  },
}
