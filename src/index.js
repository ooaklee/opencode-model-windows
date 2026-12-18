import { Plugin } from "@opencode/plugin"
import { createRouter, label } from "./router.js"

const id = "opencode-model-windows"
export default Plugin.define({
  id,
  async setup(ctx) {
    const router = createRouter(ctx.options ?? {})
    if (!router.sources.length || !router.kinds.length) return

    const hook = await ctx.session.hook("experimental.model.resolve", async event => {
      const { target, path } = router.route(event.model, new Date(), event.kind)
      if (path.length === 1) return
      // Providers finish registering asynchronously. Check at request time and only on switches.
      let catalog
      try {
        catalog = (await ctx.model.list()).data
      } catch {
        console.warn("[" + id + "] Cannot read model catalogue, keeping " + path[0])
        return
      }
      const entry = catalog.find(m => m.providerID === target.providerID && m.id === target.id)
      if (!entry || entry.enabled === false || (target.variant && !entry.variants?.some(v => v.id === target.variant))) {
        console.warn("[" + id + "] Fallback unavailable: " + label(target) + ". Keeping " + path[0])
        return
      }
      // Replace the full reference: the selected model's variant may not exist on the fallback.
      event.model = { ...target }
      if (router.debug) console.info("[" + id + "] " + event.kind + " " + path.join(" -> "))
    })
    return () => hook.dispose()
  },
})
