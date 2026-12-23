import { planSession } from "./catalogue.js"
import { localSession, pausedUntil } from "./pause.js"
import { label, sameModel } from "./router.js"
import { busy } from "./session.js"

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

async function inspectSession(ctx, router, sessionID, date) {
  const session = await localSession(ctx, sessionID)
  if (!session) return
  const expiry = await pausedUntil(ctx, sessionID, date)
  const pauseUntil = expiry ? new Date(expiry).toISOString() : "none"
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
    notes.unshift("Routing paused until " + pauseUntil + ". Peak rates may apply.")
  } else if (!enabled) {
    notes.push("Primary routing disabled.")
    predicted = current
  } else if (preferred) {
    const { route, local, problem } = await planSession(ctx, router, date, current, preferred, { stale })
    if (problem) notes.push(stale ? problem : problem + ". Keeping the current selection.")
    predicted = route?.target ?? local?.target ?? current
    change = router.nextChange(preferred, date)
  }

  // Only these display values may leave the server in a panel reply.
  const summary = {
    selection: display(current),
    preferred: display(preferred),
    confirmed: display(confirmed),
    predicted: display(predicted),
    nextChange: change?.at.toISOString() ?? "none",
    pauseUntil,
  }
  return { summary, preferred, schedule, change, notes, showChange: enabled && !expiry }
}

export async function readPanel(ctx, router, sessionID, date) {
  if (!sessionID) return null
  const status = await inspectSession(ctx, router, sessionID, date)
  return status?.summary ?? null
}

export async function readStatus(ctx, router, sessionID, date, skipped) {
  const status = await inspectSession(ctx, router, sessionID, date)
  if (!status) return "Session unavailable at this location."
  const { summary, preferred, schedule, change, notes, showChange } = status
  const lines = [
    "Selection: " + summary.selection,
    "Preferred: " + summary.preferred,
    "Last confirmed: " + summary.confirmed,
    "Predicted: " + summary.predicted,
  ]
  if (schedule) {
    lines.push(
      "Schedule: " + (schedule.name ?? "inline"),
      "Local time: " + schedule.local + " " + schedule.timezone,
      "Active window: " + (schedule.excluded ? "none (excluded date)" : schedule.window ?? "none"),
    )
    if (showChange) lines.push("Next change: " + (change
      ? summary.nextChange + " -> " + label(change.target)
      : "none in the next 8 days"))
  } else {
    lines.push(preferred ? "Schedule: no rule applies" : "Schedule: unknown")
  }
  if (skipped) notes.push("Last skipped switch: " + skipped)
  return [...lines, ...notes].join("\n")
}
