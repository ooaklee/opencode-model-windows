import { catalogueProblem } from "./catalogue.js"
import { localSession, pausedUntil } from "./pause.js"
import { label } from "./router.js"
import { busy, sameModel } from "./session.js"

const display = ref => ref?.providerID && ref.id ? label(ref) : "unknown"

// A selection or a dispatched request is not evidence of a serving model.
// Inspect only completed assistant steps in this session's current context.
async function lastConfirmed(ctx, session) {
  try {
    const messages = await ctx.session.context({ sessionID: session.id })
    const last = messages.findLast(m =>
      m.type === "assistant" && m.time?.completed != null && !m.error &&
      ["stop", "length", "tool-calls"].includes(m.finish) &&
      (!m.sessionID || m.sessionID === session.id) &&
      (!session.fork || m.time.created >= session.time.created))
    return last?.model
  } catch {
    return undefined
  }
}

// Mirror the prompt hook's pin change, then any same-provider request substitution.
async function predict(ctx, router, date, current, preferred, stale, notes) {
  const route = router.route(preferred, date)
  const pin = route.crossesProvider ? route.target : preferred
  if (!sameModel(current, pin)) {
    if (stale) {
      notes.push("Manual selection takes precedence on the next prompt.")
    } else {
      const problem = await catalogueProblem(ctx, pin, route.target)
      if (!problem) return route.target
      notes.push(problem + ". Keeping the current selection.")
    }
  }

  // Even if restoration failed, the request hook can route within the current provider.
  const request = router.route(current, date)
  if (request.crossesProvider || request.path.length === 1) return current
  const problem = await catalogueProblem(ctx, request.target)
  if (!problem) return request.target
  notes.push(problem + ". Keeping the current selection.")
  return current
}

export async function readStatus(ctx, router, sessionID, date, skipped) {
  const session = await localSession(ctx, sessionID)
  if (!session) return "Session unavailable at this location."
  const expiry = await pausedUntil(ctx, sessionID, date)
  const current = session.model
  const notes = []
  let preferred = current
  let stale = false
  const enabled = router.kinds.includes("primary")
  if (!current) {
    notes.push("Unpinned session. The next request determines the model.")
  } else if (enabled && router.crossProvider) {
    try {
      const saved = await ctx.storage.get("session:" + sessionID)
      stale = Boolean(saved && !sameModel(current, saved.selected))
      if (saved && !stale) {
        preferred = saved.preferred
        notes.push("Restoration pending. Switching providers requires an idle session and a non-queued prompt.")
      }
    } catch {
      preferred = undefined
      notes.push("Cannot read the saved preference.")
    }
    if (busy(session)) notes.push("Session busy. Provider switches wait for an eligible prompt.")
  }

  const confirmed = await lastConfirmed(ctx, session)
  const schedule = preferred && router.describe(preferred, date)
  let predicted = preferred
  let change
  if (expiry) {
    predicted = current
    notes.unshift("Routing paused until " + new Date(expiry).toISOString() + ". Peak rates may apply.")
  } else if (!enabled) {
    notes.push("Primary routing disabled.")
    predicted = current
  } else if (preferred) {
    predicted = await predict(ctx, router, date, current, preferred, stale, notes)
    change = router.nextChange(preferred, date)
  }

  const lines = [
    "Selection: " + display(current),
    "Preferred: " + display(preferred),
    "Last confirmed: " + display(confirmed),
    "Predicted: " + display(predicted),
  ]
  if (schedule) {
    lines.push(
      "Schedule: " + (schedule.name ?? "inline"),
      "Local time: " + schedule.local + " " + schedule.timezone,
      "Active window: " + (schedule.excluded ? "none (excluded date)" : schedule.window ?? "none"),
    )
    if (enabled && !expiry) lines.push("Next change: " + (change
      ? change.at.toISOString() + " -> " + label(change.target)
      : "none in the next 8 days"))
  } else {
    lines.push(preferred ? "Schedule: no rule applies" : "Schedule: unknown")
  }
  if (skipped) notes.push("Last skipped switch: " + skipped)
  return [...lines, ...notes].join("\n")
}
