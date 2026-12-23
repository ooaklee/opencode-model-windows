import { label } from "./router.js"

const durations = ["15m", "30m", "1h", "2h"]
const move = (index, delta, size) => (index + delta + size) % size

// Snapshot primitives rather than retaining OpenCode's reactive session object.
export function panelTarget(ctx) {
  const route = ctx.ui.router.current()
  if (route.type !== "session") return
  const sessionID = route.sessionID
  const session = ctx.data.session.get(sessionID)
  const { directory, workspaceID } = session?.location ?? {}
  if (!directory) return
  const selection = session.model ? label(session.model) : "unknown"
  return { sessionID, directory, workspaceID, selection }
}

function sameTarget(a, b) {
  return a?.sessionID === b?.sessionID && a?.directory === b?.directory &&
    a?.workspaceID === b?.workspaceID && a?.selection === b?.selection
}

const options = ({ directory, workspaceID }) => ({
  location: workspaceID ? { directory, workspaceID } : { directory },
})

function utc(value) {
  if (value === "none") return "none"
  if (!Number.isFinite(Date.parse(value))) return "unknown"
  return new Date(value).toISOString().slice(0, 19).replace("T", " ") + " UTC"
}

function action(state) {
  return state.data.pauseUntil === "none" ? "Pause for " + durations[state.duration] : "Resume routing"
}

function choices(state) {
  if (state.confirm) return ["cancel", "apply"]
  return state.data ? ["change", "refresh", "close"] : ["refresh", "close"]
}

export function panelView(state, compact = false) {
  const { target, data, busy, confirm, index, notice } = state
  const lines = []
  if (target) lines.push((compact && !confirm ? "" : "Session: ") + target.sessionID)
  if (busy) lines.push(busy)
  else if (confirm) {
    lines.push("Selection: " + (data.selection === "unknown" ? "No pinned model" : data.selection), action(state) + "?")
  } else if (data) {
    if (data.pauseUntil !== "none") lines.push((compact ? "Paused to: " : "Paused until: ") + utc(data.pauseUntil))
    lines.push(
      "Preferred: " + data.preferred,
      "Last confirmed: " + data.confirmed,
      "Predicted: " + data.predicted,
    )
    if (data.pauseUntil === "none") lines.push((compact ? "Next: " : "Next change: ") + utc(data.nextChange))
  }
  if (notice) lines.push(notice)
  const titles = { cancel: "Cancel", close: "Close", refresh: "Refresh" }
  const rows = busy || !target ? [] : choices(state).map((item, i) => {
    const hint = item === "change" && data.pauseUntil === "none" ? "  ← → duration" : ""
    return (index === i ? "> " : "  ") + (titles[item] ?? action(state)) + hint
  })
  if (confirm && data.pauseUntil === "none") rows.unshift("Peak rates may apply.")
  return { lines, rows }
}

// Each refresh owns one target object. Even switching A -> B -> A invalidates
// the first A's replies and confirmations. Mutations always use the captured ID.
export function createPanel(ctx, rpc, render) {
  let state = { index: 0, duration: 1 }
  let closed = false
  let timer
  function update(patch) {
    state = { ...state, ...patch }
    render(state)
  }

  function active(target) {
    return !closed && target === state.target && sameTarget(target, panelTarget(ctx))
  }

  async function refresh(target = panelTarget(ctx), notice, retry = true) {
    clearTimeout(timer)
    if (closed) return
    update({
      target, data: undefined, busy: target && "Reading route…", index: 0, confirm: false,
      notice: target ? undefined : "Open a session to inspect its route.",
    })
    if (!target) return
    let data
    try {
      data = await rpc.panel({ sessionID: target.sessionID }, options(target))
    } catch {
      // A server exception can include provider details.
    }
    if (!active(target)) return
    if (!data || data.selection !== target.selection) {
      return update({ busy: undefined, notice: data ? "Selection changed. Refresh the route." : "Route unavailable. Try refreshing." })
    }
    const delay = Date.parse(data.pauseUntil === "none" ? data.nextChange : data.pauseUntil) - Date.now()
    // The server samples the clock before reading the session. A slow
    // reply can already be out of date. Bound retries in case of clock skew.
    if (delay <= 0) {
      if (retry) return refresh(target, notice, false)
      return update({ busy: undefined, notice: "Route unavailable. Try refreshing." })
    }
    update({ data, busy: undefined, notice })
    if (delay > 0 && delay < 2 ** 31) timer = setTimeout(() => refresh(), delay)
  }

  function sync(target) {
    if (!closed && (!state.target || !sameTarget(state.target, target))) return refresh(target)
  }

  async function apply() {
    const { target, duration, data } = state
    const { sessionID, selection } = target
    const input = { sessionID, selection: selection === "unknown" ? "unpinned" : selection, expectedPauseUntil: data.pauseUntil }
    const pause = data.pauseUntil === "none"
    clearTimeout(timer)
    update({ busy: "Updating routing…", confirm: false, notice: undefined })
    let notice
    try {
      const result = pause
        ? await rpc.pause({ ...input, spec: durations[duration] }, options(target))
        : await rpc.resume(input, options(target))
      if (!result.startsWith(pause ? "Routing paused until " : "Routing resumed.")) notice = "Change declined. Check the current state."
    } catch {
      notice = "Change unconfirmed. Check the pause state."
    }
    if (active(target)) await refresh(panelTarget(ctx), notice)
  }

  function press(key) {
    if (closed) return
    if (!active(state.target)) return sync(panelTarget(ctx))
    if (state.busy || !state.target) return
    const list = choices(state)
    if (key === "return") {
      switch (list[state.index]) {
        case "apply": return apply()
        case "cancel": return update({ confirm: false, index: 0 })
        case "close": return ctx.ui.dialog.clear()
        case "refresh": return refresh()
        case "change": return update({ confirm: true, index: 0, notice: undefined })
      }
    }
    const delta = ["up", "left", "shift+tab"].includes(key) ? -1 : 1
    if (!state.confirm && (key === "left" || key === "right")) {
      if (state.index === 0 && state.data?.pauseUntil === "none") {
        update({ duration: move(state.duration, delta, durations.length) })
      }
      return
    }
    update({ index: move(state.index, delta, list.length) })
  }

  return {
    sync, press,
    dispose() {
      closed = true
      clearTimeout(timer)
    },
  }
}
