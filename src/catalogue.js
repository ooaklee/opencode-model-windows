import { label } from "./router.js"

// Check all references involved in a switch against one live catalogue snapshot.
export async function catalogueProblem(ctx, ...targets) {
  let catalogue
  try {
    catalogue = (await ctx.model.list()).data
  } catch {
    // Provider errors can contain credentials. Report only the failed lookup.
  }
  if (!Array.isArray(catalogue)) return "Cannot read model catalogue"
  for (const target of new Set(targets)) {
    const entry = catalogue.find(m => m.providerID === target.providerID && m.id === target.id)
    const variant = target.variant
    if (!entry || entry.enabled === false ||
      (variant && variant !== "default" && !entry.variants?.some(v => v.id === variant))) {
      return "Model or variant unavailable: " + label(target)
    }
  }
}
