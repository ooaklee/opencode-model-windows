import { key, label, sameModel } from "./router.js"

export function modelProblem(catalogue, target) {
  const entry = catalogue.find(m => m?.providerID === target.providerID && m.id === target.id)
  if (!entry) return "Missing model"
  if (entry.enabled === false) return "Disabled model"
  const variant = target.variant
  if (variant && variant !== "default" && (!Array.isArray(entry.variants) || !entry.variants.some(v => v?.id === variant))) {
    return "Unsupported variant"
  }
}

export async function readCatalogue(ctx) {
  try {
    const { data } = await ctx.model.list()
    if (Array.isArray(data)) return data
  } catch {
    // Provider errors can contain credentials. Report only the failed lookup.
  }
}

// A nested window can change before the request hook runs. Retain only
// eligibility for reachable local targets, never the provider catalogue.
export function localEligibility(router, source, catalogue) {
  const visited = new Set()
  const eligible = new Set()
  function visit(model) {
    if (visited.has(key(model))) return
    visited.add(key(model))
    for (const target of router.fallbacks(model)) {
      if (target.providerID !== source.providerID) continue
      if (!modelProblem(catalogue, target)) eligible.add(label(target))
      visit(target)
    }
  }
  visit(source)
  return eligible
}

// A local route after a provider switch must restore the original pin as
// well as being able to serve the request. Check both against one snapshot.
export function chooseRoute(catalogue, candidates, restore) {
  if (!candidates.length) return {}
  if (!catalogue) return { problem: "Cannot read model catalogue" }
  let missing
  for (const route of candidates) {
    if (!route.crossesProvider && restore && modelProblem(catalogue, restore)) {
      missing ??= restore
    } else if (modelProblem(catalogue, route.target)) {
      missing ??= route.target
    } else {
      return { route }
    }
  }
  const problem = candidates.length === 1
    ? "Model or variant unavailable: " + label(missing)
    : "No available fallback model or variant"
  return { problem }
}

// Status and the prompt hook must agree on both the pin and the serving model.
// With no change of provider, defer the lookup to the request hook.
export async function planSession(ctx, router, date, current, preferred, { prompt, stale } = {}) {
  const restoring = !sameModel(preferred, current)
  const candidates = [...router.candidates(preferred, date)]
  if (prompt && !restoring && !candidates.some(route => route.crossesProvider)) return {}
  if (!candidates.length) {
    if (!restoring) return {}
    candidates.push(router.route(preferred, date))
  }
  const catalogue = await readCatalogue(ctx)
  const choice = stale
    ? { problem: "Manual selection takes precedence on the next prompt." }
    : chooseRoute(catalogue, candidates, restoring ? preferred : undefined)
  if (choice.route || (!restoring && !stale)) return { ...choice, catalogue }

  // If the original pin cannot be restored, the current pin can still
  // use its own same-provider rule. Never read the catalogue a second time.
  const local = [...router.candidates(current, date)].filter(route => !route.crossesProvider)
  return { ...choice, catalogue, local: chooseRoute(catalogue, local).route }
}
