import { label } from "./router.js"

export function validPauseSpec(spec) {
  return typeof spec === "string" && /^(?:[1-9]\d*[mh]|until (?:[01]\d|2[0-3]):[0-5]\d)$/.test(spec)
}

function expiry(spec, date) {
  if (!validPauseSpec(spec)) return
  if (spec.startsWith("until ")) {
    const [hour, minute] = spec.slice(6).split(":").map(Number)
    const end = new Date(date).setUTCHours(hour, minute, 0, 0)
    if (end > date.getTime()) return end
    return
  }
  const minutes = Number(spec.slice(0, -1)) * (spec.endsWith("h") ? 60 : 1)
  const end = new Date(date.getTime() + minutes * 60_000)
  if (Number.isFinite(end.getTime())) return end.getTime()
}

// Use the same location boundary for status and mutations. Never trust a session
// ID supplied by another workspace, even if the server can look it up.
export async function localSession(ctx, sessionID) {
  const session = await ctx.session.get({ sessionID })
  if (session?.id === sessionID && session.location?.directory &&
      session.location.directory === ctx.location?.directory &&
      session.location.workspaceID === ctx.location.workspaceID) return session
}

const pauseKey = sessionID => "pause:" + sessionID

// Store an absolute instant separately from ownership of a fallback. Expiry
// needs no timer or write that could accidentally remove a newer pause.
export async function pausedUntil(ctx, sessionID, date) {
  if (!sessionID || !ctx.storage) return
  return activeExpiry(await ctx.storage.get(pauseKey(sessionID)), date)
}

function activeExpiry(end, date) {
  if (Number.isFinite(end) && end > date.getTime()) return end
}

async function changePause(ctx, action, input, now, onPaused) {
  const { sessionID, expectedPauseUntil } = input
  try {
    let saved
    if (expectedPauseUntil !== undefined) {
      // Check ownership before reading storage. A manual model change can
      // happen during that read, outside our queue, so fetch the pin last.
      if (!await localSession(ctx, sessionID)) return "Session unavailable at this location."
      saved = await ctx.storage.get(pauseKey(sessionID))
    }
    const session = await localSession(ctx, sessionID)
    if (!session) return "Session unavailable at this location."
    const current = session.model ? label(session.model) : "unpinned"
    const selection = "Selection: " + current
    if ((action === "pause" || input.selection !== undefined) && current !== input.selection) {
      return "Selection changed. Run the command again.\n" + selection
    }
    // An older panel must not replace or resume a pause set by another client.
    // Check inside the same session queue as the write.
    if (expectedPauseUntil !== undefined) {
      const end = activeExpiry(saved, now())
      const actual = end ? new Date(end).toISOString() : "none"
      if (actual !== expectedPauseUntil) return "Pause changed. Check session status."
    }
    if (action === "resume") {
      await ctx.storage.remove(pauseKey(sessionID))
      return "Routing resumed. The next eligible request follows the schedule.\n" + selection
    }
    const end = expiry(input.spec, now())
    if (end === undefined) return "Invalid pause. Use 30m, 2h or until HH:mm with a future time today in UTC."
    await ctx.storage.set(pauseKey(sessionID), end)
    onPaused?.(sessionID)
    return "Routing paused until " + new Date(end).toISOString() + "\n" + selection + "\nPeak rates may apply."
  } catch {
    return "Cannot update the routing pause. Check session status."
  }
}

// Serialise only the final routing action with commands. A pause can still
// take effect during a slow catalogue lookup, but cannot acknowledge an old
// selection while a provider switch is already in flight.
export function pauseControl(ctx, now, note, mutations, onPaused) {
  async function active(sessionID) {
    try {
      return Boolean(await pausedUntil(ctx, sessionID, now()))
    } catch {
      note(sessionID, "Could not check the routing pause.")
      console.warn("[opencode-model-windows] Cannot read pause state. Keeping the current selection.")
      return true
    }
  }

  return {
    active,
    change: (action, input) => mutations.run(input.sessionID, () => changePause(ctx, action, input, now, onPaused)),
    clear: id => mutations.run(id, () => ctx.storage.remove(pauseKey(id))),
    whenRunning: (id, task) => mutations.run(id, async () => {
      if (!(await active(id))) return task()
    }),
  }
}
