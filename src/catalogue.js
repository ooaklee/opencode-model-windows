import { label } from "./router.js"

export function modelProblem(catalogue, target) {
  const entry = catalogue.find(m => m.providerID === target.providerID && m.id === target.id)
  if (!entry) return "Missing model"
  if (entry.enabled === false) return "Disabled model"
  const variant = target.variant
  if (variant && variant !== "default" && !entry.variants?.some(v => v.id === variant)) {
    return "Unsupported variant"
  }
}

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
    if (modelProblem(catalogue, target)) return "Model or variant unavailable: " + label(target)
  }
}
