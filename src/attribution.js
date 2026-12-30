import { createHash } from "node:crypto"
import { workspaceKey } from "./history.js"
import { key, parseRef, sameModel } from "./router.js"

const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
const ref = ({ providerID, id, variant }) => ({ providerID, id, variant })
const success = new Set(["stop", "length", "tool-calls"])
const types = [
  "session.step.started", "session.step.ended", "session.step.failed", "session.deleted",
  "session.model.selected", "session.retry.scheduled",
  "session.execution.failed", "session.execution.interrupted", "session.execution.succeeded",
]

// The observer receives replacements keyed by (workspace, id), never a stream
// of increments. No event payloads, directory names or raw IDs leave this layer.
export function attribution(ctx, router, observe, history) {
  const workspace = workspaceKey(ctx.location)
  const decisions = new Map()
  const trackedModels = new Set(router.sources)
  for (const source of router.sources) {
    for (const target of router.fallbacks(parseRef(source))) trackedModels.add(key(target))
  }
  let sequence = 0
  let disconnected = false
  const pins = new Map()
  const pending = new Map()
  const completed = new Set()
  const controller = new AbortController()

  function send(update) {
    try {
      observe?.(update)
    } catch {
      // The consumer is optional. A failed observation must never stop routing.
      if (!update.incomplete) gap()
    }
  }

  function gap(at, id) {
    history?.gap(at, id)
    send({ incomplete: true })
  }

  // Bound in-flight state and the recent replay cache independently of any
  // durable history. Eviction of unmatched evidence means coverage is partial.
  function remember(map, id, value) {
    map.set(id, value)
    if (map.size > 1024) {
      map.delete(map.keys().next().value)
      gap()
    }
  }

  function pin(sessionID, saved, scheduledAt) {
    if (!saved?.preferred || !saved.selected) {
      if (saved) gap()
      pins.delete(sessionID)
      return
    }
    const held = { preferred: ref(saved.preferred), selected: ref(saved.selected) }
    remember(pins, sessionID, held)
    // A pause or manual selection during the catalogue lookup invalidates
    // this particular decision, even if the user selects the same pin again.
    function renew(date) {
      if (pins.get(sessionID) === held) held.proof = { since: +date }
    }
    if (scheduledAt) renew(scheduledAt)
    return renew
  }

  function endDecision(sessionID) {
    const saved = pins.get(sessionID)
    if (saved) pin(sessionID, saved)
  }

  async function recover(sessionID) {
    // Busy and queued prompts bypass the switcher, including after a restart.
    if (pins.has(sessionID)) return
    try {
      const saved = await ctx.storage.get("session:" + sessionID)
      if (saved && !pins.has(sessionID)) pin(sessionID, saved)
    } catch {
      gap()
    }
  }

  // OpenCode's resolve hook has no assistant ID. Bridge just the interval
  // until dispatch. Once started, each step has its own independent lifetime.
  function resolved(event, original, time, clock) {
    const { sessionID, agent, model } = event
    const primary = event.kind === "primary"
    if (!sessionID || !original || !model) {
      if (primary) gap()
      return
    }
    const saved = pins.get(sessionID)
    if (primary && saved && !sameModel(saved.selected, original)) pins.delete(sessionID)
    const owned = pins.get(sessionID)
    const source = owned?.preferred ?? original
    // Retain only the dispatch signature of unrelated requests. Otherwise
    // a concurrent compaction can be mistaken for a primary step.
    const tracked = primary && router.kinds.includes("primary") && router.sources.includes(key(source))
    if (disconnected) {
      if (tracked) gap()
      return
    }
    const queue = decisions.get(sessionID)
    if (queue === null) return
    // Even an auxiliary signature can disambiguate a delayed start. After
    // overflow, resume matching only at the next execution boundary.
    if (queue?.length === 16) {
      decisions.set(sessionID, null)
      return gap()
    }
    const dispatch = { agent, target: ref(model), time, sequence: ++sequence }
    if (tracked) Object.assign(dispatch, {
      source: ref(source), clock, routed: !sameModel(original, model), proof: owned?.proof,
    })
    if (queue) queue.push(dispatch)
    else remember(decisions, sessionID, [dispatch])
  }

  // A tool loop can keep a session pin after the original window ends.
  // Check the intervening minutes as well, including gaps between allow windows.
  function continues({ source, proof, target }, date) {
    if (!proof || date < proof.since) return false
    // Advance once per elapsed minute across all the tool steps in this run.
    const minute = Math.floor(+date / 60000)
    if (proof.ended !== undefined) return minute < proof.ended
    if (proof.checked === undefined) {
      proof.window = router.describe(source, new Date(proof.since)).window
      proof.checked = Math.floor(proof.since / 60000)
    }
    if (minute - proof.checked > 8 * 1440) {
      gap()
      return false
    }
    while (proof.checked < minute) {
      const at = new Date(++proof.checked * 60000)
      const current = router.describe(source, at)
      if (current.excluded || current.window !== proof.window || !eligible(source, target, at)) {
        proof.ended = proof.checked
        return false
      }
    }
    return true
  }

  function eligible(source, target, date) {
    for (const route of router.candidates(source, date)) {
      if (sameModel(route.target, target)) return true
    }
    return false
  }

  function retire(id) {
    completed.add(id)
    if (completed.size > 2048) completed.delete(completed.values().next().value)
  }

  function equivalent(a, b) {
    if (!a.source || !b.source) return a.source === b.source
    return sameModel(a.source, b.source) && a.routed === b.routed && a.proof === b.proof
  }

  async function start(data, id, previous) {
    const { sessionID, started } = data
    // Step events alone do not identify primary versus auxiliary requests.
    if (!Number.isSafeInteger(started) || started < 0) {
      decisions.delete(sessionID)
      return gap(undefined, id)
    }
    // A resolver may run while the store is loading. Its decision belongs
    // to a later start, even when the timestamps share a millisecond.
    const before = sequence
    if (!history) return matchStart(data, id, previous, before)
    let matched = false
    const result = await history.dispatch(id, started, saved => {
      matched = true
      return matchStart(data, id, previous ?? saved, before)
    }, previous?.row.started)
    if (result === false && !matched) {
      // On a failed lookup, a matching resolution could otherwise be used
      // by the next step. Preserve other routes and later decisions.
      const queue = decisions.get(sessionID)
      if (!queue) return
      const rest = queue.filter(d => d.sequence > before || d.agent !== data.agent ||
        d.time > started || !sameModel(d.target, data.model))
      if (rest.length) decisions.set(sessionID, rest)
      else decisions.delete(sessionID)
    }
  }

  function matchStart(data, id, previous, before) {
    const { sessionID, started, model, agent } = data
    if (previous && started < previous.lastStart) return
    const queue = decisions.get(sessionID)
    const serving = model?.providerID && model.id ? key(model) : undefined
    if (!queue && !previous) {
      // Without a resolution we cannot infer the preferred model or kind.
      // Warn only for possible configured steps, never invent a row.
      if (history && router.kinds.includes("primary") && trackedModels.has(serving)) gap(started)
      return retire(id)
    }
    const sameDispatch = previous?.target ? sameModel(previous.target, model) : previous?.serving === serving
    if (previous && started === previous.lastStart) {
      if (previous.serving !== serving) previous.serving = undefined
      if (!sameDispatch) previous.scheduled = false
      return previous
    }
    // A retry can reuse the step ID without invoking our resolver again.
    // A repeated start may only claim a new resolution after OpenCode has
    // scheduled that retry. Another step can have an identical route.
    const candidates = (queue ?? []).filter(d => {
      if (d.sequence > before || d.agent !== agent || d.time > started) return false
      if (!previous) return true
      return previous.retryAfter !== undefined && d.sequence > previous.retryAfter &&
        d.source && key(d.source) === previous.row.preferred && sameModel(d.target, model)
    })
    function redispatch(keepCredit) {
      previous.retryAfter = undefined
      previous.lastStart = started
      previous.scheduled &&= keepCredit
      previous.serving = serving
      remember(pending, id, previous)
      return previous
    }
    if (!candidates.length) {
      if (previous) return redispatch(Boolean(sameDispatch))
      retire(id)
      return gap()
    }
    // Allow a later hook to override a lone resolution. When several are
    // waiting only dispatch evidence can distinguish them.
    const matches = candidates.filter(d => sameModel(d.target, model))
    const decision = candidates.length === 1 ? candidates[0] : matches[0]
    if (!decision || matches.some(other => !equivalent(other, decision))) {
      const rest = queue.filter(d => !candidates.includes(d))
      if (rest.length) decisions.set(sessionID, rest)
      else decisions.delete(sessionID)
      if (candidates.some(d => d.source)) gap(started)
      if (previous) return redispatch(false)
      return retire(id)
    }
    queue.splice(queue.indexOf(decision), 1)
    if (!queue.length) decisions.delete(sessionID)
    if (!decision.source) return retire(id)
    const { source, target, routed, clock } = decision
    const date = clock ?? new Date(started)
    const group = router.describe(source, date, { includeRule: true })
    const row = previous?.row ?? {
      id, workspace, started, preferred: key(source), schedule: group.name,
      timezone: group.timezone, window: group.window,
      ...(group.excluded && { excluded: true }),
      ...(group.mode === "allow" && { mode: group.mode }),
      ...(group.days && { days: group.days }),
    }
    // A later hook may override the proposed model. A pin by itself also
    // cannot establish that a route still applies after a boundary.
    const confirmed = routed || continues(decision, date)
    const scheduled = confirmed && row.preferred === key(source) &&
      sameModel(target, model) && !sameModel(source, model) &&
      eligible(source, target, date)
    const step = { row, serving, scheduled, target, lastStart: started }
    remember(pending, id, step)
    if (!previous) send({ ...row, outcome: "pending", scheduled: false })
    return step
  }

  async function handle({ type, data }) {
    const { sessionID, assistantMessageID } = data
    if (type === "session.model.selected") {
      if (!sameModel(pins.get(sessionID)?.selected, data.model)) pins.delete(sessionID)
      return
    }
    if (type === "session.deleted" || type.startsWith("session.execution.")) {
      decisions.delete(sessionID)
      if (type === "session.deleted") pins.delete(sessionID)
      else endDecision(sessionID)
      return
    }
    if (!assistantMessageID || !sessionID) {
      if (type === "session.step.started") decisions.delete(sessionID)
      return gap()
    }
    const id = digest(workspace, sessionID, assistantMessageID)
    if (completed.has(id)) {
      // Retry storage after a failed terminal write. A settled row is immutable.
      if (type === "session.step.ended" || type === "session.step.failed") {
        history?.finish(id, type === "session.step.failed" || !success.has(data.finish))
      }
      return
    }
    const step = pending.get(id)
    if (type === "session.retry.scheduled") {
      const before = sequence
      const saved = await history?.retry(id)
      if (step && (!history || saved)) step.retryAfter = before
      else if (saved) remember(pending, id, { ...saved, retryAfter: before })
      return
    }
    if (type === "session.step.started") return start(data, id, step)
    const failed = type === "session.step.failed" || !success.has(data.finish)
    // A restarted plugin can still settle a persisted pending step by ID.
    const settled = history?.finish(id, failed, step)
    if (!step) {
      const queue = decisions.get(sessionID)
      if (!queue) return
      // A recognised completion belongs to an earlier step. Only an orphan
      // invalidates unmatched decisions, and only those already queued.
      const before = sequence
      if (await settled || decisions.get(sessionID) !== queue) return
      const later = queue.filter(d => d.sequence > before)
      if (later.length) decisions.set(sessionID, later)
      else decisions.delete(sessionID)
      retire(id)
      if (queue.some(d => d.source && d.sequence <= before)) gap()
      return
    }
    pending.delete(id)
    retire(id)
    const { row, serving, scheduled } = step
    if (failed) {
      send({ ...row, outcome: "failed", scheduled: false })
    } else if (!serving || step.retryAfter !== undefined) {
      send({ ...row, outcome: "unknown", scheduled: false })
    } else {
      send({ ...row, outcome: "served", serving, scheduled })
    }
  }

  async function listen() {
    try {
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        try { await handle(event) } catch { gap() }
      }
    } catch {
      // Subscription failure and an unexpected end both leave a coverage gap.
    }
    if (!controller.signal.aborted) {
      disconnected = true
      gap()
    }
  }
  const events = workspace ? listen() : gap()
  return {
    pin,
    recover,
    paused: endDecision,
    resolved,
    async dispose() {
      controller.abort()
      await events
    },
  }
}
