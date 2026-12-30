import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { createHistory } from "../src/history.js"
import { createRouter, parseRef } from "../src/router.js"
import { fixture } from "./session-fixture.js"

const enabled = { enabled: true }
const confirm = { sessionID: "one", confirmed: true }
const historyKeys = f => [...f.store.keys()].filter(key => key.startsWith("history:"))
const record = (n, started = Date.now()) => ({
  row: { id: n.toString(16).padStart(64, "0"), preferred: "lab/main", timezone: "UTC", started },
  serving: "lab/other", scheduled: true, lastStart: started,
})

function open(t, ctx, collect = true) {
  const history = createHistory(ctx, collect)
  t.after(() => history.dispose())
  return history
}

async function setup(t, statistics = enabled) {
  const f = await fixture(t, {
    statistics, crossProvider: false,
    schedules: { local: { timezone: "Asia/Tokyo", windows: [{ days: ["fri"], start: "15:00", end: "17:00" }] } },
    models: {
      "lab/main": { schedule: "local", fallback: "lab/other" },
      "lab/second": { windows: [{ start: "06:00", end: "08:00" }], fallback: "lab/third" },
    },
  })
  f.catalogue.push(parseRef("lab/other"), parseRef("lab/third"))
  Object.assign(f.sessions.one, { id: "one", location: { ...f.ctx.location } })
  async function emit(type, assistantMessageID, extra = {}) {
    f.events.emit("event", { type: "session.step." + type, data: {
      sessionID: "one", agent: "worker", assistantMessageID, ...extra,
    } })
    await setImmediate()
  }
  async function start(id, source = "lab/main") {
    const event = { model: parseRef(source), sessionID: "one", agent: "worker", kind: "primary" }
    await f.hooks.get("experimental.model.resolve")(event)
    await emit("started", id, { model: event.model, started: Date.now(), prompt: "secret-text", url: "https://private" })
    return event.model
  }
  return { f, emit, start, end: id => emit("ended", id, { finish: "stop", response: "secret-response" }) }
}

test("collection requires an explicit boolean opt-in", () => {
  assert.equal(createRouter({}).statistics.enabled, false)
  for (const statistics of [null, true, {}, { enabled: "yes" }, { ...enabled, extra: true }]) {
    assert.throws(() => createRouter({ statistics }), /statistics/)
  }
})

test("default writes nothing, activation does not backfill, disabling stops collection and allows clear", async t => {
  const { f, start, end } = await setup(t, { enabled: false })
  delete f.ctx.options.statistics
  await f.restart()
  await start("old")
  await end("old")
  f.ctx.options.statistics = enabled
  await f.restart()
  assert.deepEqual(historyKeys(f), [])
  await end("old")
  await start("new")
  await end("new")
  f.ctx.options.statistics = { enabled: false }
  await f.restart()
  const reader = open(t, f.ctx, false)
  const snapshot = await reader.read()
  assert.equal(snapshot.enabled, false)
  assert.equal(snapshot.rows.length, 1)
  await start("disabled")
  await end("disabled")
  assert.deepEqual(await reader.read(), snapshot)
  assert.match(await f.rpc.clearStats(confirm), /^Routing history cleared/)
  assert.deepEqual((await reader.read()).rows, [])
})

test("out-of-order completions survive restart and replay in the original local groups", async t => {
  const { f, start, end } = await setup(t)
  await start("private-A")
  f.time("06:01")
  await start("private-B", "lab/second")
  await end("private-B")
  await f.restart()
  const reader = open(t, f.ctx, false)
  const before = await reader.read()
  const pending = before.rows.find(row => row.outcome === "pending")
  assert.equal(pending.preferred, "lab/main")
  assert.equal(pending.serving, undefined)
  assert.equal(pending.scheduled, false)
  f.time("20:00")
  await end("private-A")
  await f.restart()
  await end("private-A")
  await end("private-B")
  const { rows, incomplete } = await reader.read()
  assert.equal(incomplete, false)
  assert.equal(rows.length, 2)
  const [a, b] = rows.sort((a, b) => a.started - b.started)
  assert.deepEqual(a, { ...pending, outcome: "served", serving: "lab/other", scheduled: true })
  assert.equal(a.schedule, "local")
  assert.equal(a.timezone, "Asia/Tokyo")
  assert.equal(a.window, "15:00–17:00")
  assert.deepEqual(a.days, ["fri"])
  assert.equal(b.outcome, "served")
  assert.equal(b.preferred, "lab/second")
  assert.equal(b.serving, "lab/third")
  assert.equal(b.window, "06:00–08:00")
  assert.doesNotMatch(JSON.stringify([...f.store]), /private-|secret-|https:|worker|\/project|sessionID|assistantMessageID/)
})

test("the start day determines UTC expiry even for late completions and paginated data", async t => {
  const f = await fixture(t)
  const h = open(t, f.ctx)
  const time = stamp => t.mock.timers.setTime(Date.parse("2027-01-" + stamp + "Z"))
  time("01T23:59:59")
  for (let i = 0; i < 103; i++) await h.start(record(i))
  time("02T00:00:00")
  await h.start(record(103))
  time("07T23:59:59")
  assert.equal((await h.read()).rows.length, 104)
  time("08T00:00:00")
  await h.finish(record(0).row.id, false)
  await h.finish(record(103).row.id, true)
  await h.start(record(104))
  const report = await h.read()
  assert.equal(report.from, "2027-01-02")
  assert.equal(report.to, "2027-01-08")
  assert.deepEqual(report.rows.map(row => row.outcome), ["failed", "pending"])
  assert.equal(report.rows[0].serving, undefined)
  assert.equal(historyKeys(f).length, 2)
})

test("workspace reads and clears are isolated, including two IDs at the same directory", async t => {
  const { f } = await setup(t)
  const first = open(t, f.ctx)
  const other = open(t, { ...f.ctx, location: { ...f.ctx.location, workspaceID: "private-ID" } })
  await first.start(record(1))
  await other.start(record(1))
  await other.finish(record(1).row.id, true)
  const a = await first.read()
  const b = await other.read()
  assert.equal(a.rows.length, 1)
  assert.equal(b.rows.length, 1)
  assert.notEqual(a.rows[0].workspace, b.rows[0].workspace)
  assert.match(await f.rpc.clearStats({ ...confirm, confirmed: false }), /Confirm/)
  f.sessions.one.location.workspaceID = "private-ID"
  assert.match(await f.rpc.clearStats(confirm), /unavailable/)
  assert.deepEqual(await first.read(), a)
  delete f.sessions.one.location.workspaceID
  assert.match(await f.rpc.clearStats(confirm), /^Routing history cleared/)
  assert.deepEqual((await first.read()).rows, [])
  assert.deepEqual(await other.read(), b)
  assert.doesNotMatch(JSON.stringify([...f.store]), /private-ID/)
})

test("clear survives late completions, restart and replay but accepts a new step", async t => {
  const { f, start, end } = await setup(t)
  const first = record(7)
  await start("old")
  await f.rpc.clearStats(confirm)
  await end("old")
  await f.restart()
  await end("old")
  f.time("06:01")
  const h = open(t, f.ctx)
  await h.start(first)
  assert.deepEqual((await h.read()).rows, [])
  await start("new")
  await end("new")
  assert.equal((await h.read()).rows.length, 1)
})

test("conflicting dispatches cannot earn credit and a retry after restart can change the serving model", async t => {
  const { f, start, emit, end } = await setup(t)
  await start("conflict")
  await emit("started", "conflict", { model: parseRef("lab/third"), started: Date.now() })
  await end("conflict")
  f.time("06:02")
  await start("retry")
  await f.restart()
  f.time("06:03")
  await emit("started", "retry", { model: parseRef("lab/third"), started: Date.now() })
  await end("retry")
  await emit("started", "unrelated", { model: parseRef("lab/third"), started: Date.now() })
  await end("unrelated")
  const { rows } = await open(t, f.ctx).read()
  assert.equal(rows.length, 2)
  const [a, b] = rows.sort((a, b) => a.started - b.started)
  assert.equal(a.outcome, "unknown")
  assert.equal(a.serving, undefined)
  assert.equal(b.started, Date.parse("2026-12-18T06:02Z"))
  assert.equal(b.scheduled, false)
  assert.equal(b.serving, "lab/third")
})

test("lost attribution and failed writes leave a persistent gap for the affected days only", async t => {
  const { f, start, end, emit } = await setup(t)
  await emit("started", undefined, { started: Date.now() })
  await f.restart()
  const reader = open(t, f.ctx, false)
  assert.equal((await reader.read()).incomplete, true)
  t.mock.timers.setTime(Date.parse("2026-12-19T06:00Z"))
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (key.includes(":day:") && !key.endsWith(":gap")) throw new Error("private-credential")
    return set(key, value)
  }
  const dispatch = await start("lost", "lab/second")
  assert.equal(dispatch.id, "third")
  await end("lost")
  await f.restart()
  f.ctx.storage.set = set
  t.mock.timers.setTime(Date.parse("2026-12-25T00:00Z"))
  const partial = await reader.read()
  assert.equal(partial.incomplete, true)
  assert.deepEqual(partial.rows, [])
  assert.doesNotMatch(JSON.stringify([...f.store]), /private-credential/)
  t.mock.timers.setTime(Date.parse("2026-12-26T00:00Z"))
  assert.equal((await reader.read()).incomplete, false)
})

test("unavailable storage reports no totals and retries a failed gap write on recovery", async t => {
  const f = await fixture(t)
  const h = open(t, f.ctx)
  await h.start(record(1))
  const { get, set } = f.ctx.storage
  f.ctx.storage.get = f.ctx.storage.set = async () => { throw new Error("offline") }
  await h.finish(record(1).row.id, false)
  const view = await h.read()
  assert.equal(view.unavailable, true)
  assert.equal(view.rows, undefined)
  Object.assign(f.ctx.storage, { get, set })
  await h.dispose()
  const after = await open(t, f.ctx, false).read()
  assert.equal(after.incomplete, true)
  assert.equal(after.rows[0].outcome, "pending")
})

test("failed clear cannot claim success or erase routing state, and a second clear recovers", async t => {
  const { f } = await setup(t)
  const h = open(t, f.ctx)
  const saved = { preferred: parseRef("lab/main"), selected: parseRef("other/model") }
  f.store.set("session:one", saved)
  f.store.set("pause:one", Date.now() + 60_000)
  await h.start(record(1))
  await h.start(record(2))
  await h.finish(record(1).row.id, false)
  await h.finish(record(2).row.id, false)
  const { remove, set, scan } = f.ctx.storage
  f.ctx.storage.set = async () => { throw new Error("offline") }
  assert.match(await f.rpc.clearStats(confirm), /Could not clear/)
  f.ctx.storage.set = set
  assert.equal((await h.read()).rows.length, 2)
  let deleted = 0
  f.ctx.storage.remove = async key => {
    if (deleted++) throw new Error("removal failed")
    return remove(key)
  }
  assert.match(await f.rpc.clearStats(confirm), /Could not clear/)
  f.ctx.storage.remove = remove
  await f.restart()
  await h.finish(record(2).row.id, false)
  const partial = await open(t, f.ctx, false).read()
  assert.equal(partial.incomplete, true)
  assert.deepEqual(partial.rows, [])
  f.ctx.storage.scan = async () => { throw new Error("read failed") }
  assert.equal((await h.read()).unavailable, true)
  assert.match(await f.rpc.clearStats(confirm), /Could not clear/)
  f.ctx.storage.scan = scan
  assert.match(await f.rpc.clearStats(confirm), /^Routing history cleared/)
  assert.equal((await h.read()).incomplete, false)
  assert.deepEqual(f.store.get("session:one"), saved)
  assert.equal(f.store.get("pause:one"), Date.now() + 60_000)
  assert.equal(historyKeys(f).length, 1)
})

test("malformed records and scans never leak payloads or delete another namespace", async t => {
  const { f } = await setup(t)
  const h = open(t, f.ctx)
  await h.start(record(1))
  const key = historyKeys(f)[0]
  f.store.set(key, { ...f.store.get(key), preferred: "https://secret" })
  const result = await h.read()
  assert.equal(result.incomplete, true)
  assert.deepEqual(result.rows, [])
  f.store.set("pause:one", 1234)
  f.ctx.storage.scan = async () => ({ entries: [{ key: "pause:one", value: 1234 }] })
  assert.match(await f.rpc.clearStats(confirm), /Could not clear/)
  assert.equal(f.store.get("pause:one"), 1234)
})

test("failed retry persistence cannot give an old fallback credit for serving", async t => {
  const { f, start, end, emit } = await setup(t)
  await start("retry")
  const h = open(t, f.ctx, false)
  await h.read()
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (value.outcome === "pending") throw new Error("temporary outage")
    await set(key, value)
  }
  f.time("06:01")
  await emit("started", "retry", { model: parseRef("lab/third"), started: Date.now() })
  await end("retry")
  const report = await h.read()
  assert.equal(report.incomplete, true)
  assert.equal(report.rows[0].outcome, "unknown")
  assert.equal(report.rows[0].scheduled, false)
})

test("a delayed or replayed completion after restart preserves the next decision in the same session", async t => {
  const { f, start, end, emit } = await setup(t)
  await start("A")
  await start("B", "lab/second")
  await end("B")
  await f.restart()
  f.time("06:02")
  const event = { model: parseRef("lab/main"), sessionID: "one", agent: "worker", kind: "primary" }
  await f.hooks.get("experimental.model.resolve")(event)
  await end("A")
  await end("B")
  await emit("started", "C", { model: event.model, started: Date.now() })
  await end("C")
  const report = await open(t, f.ctx, false).read()
  assert.equal(report.rows.length, 3)
  assert.equal(report.incomplete, false)
  assert.ok(report.rows.every(row => row.outcome === "served" && row.scheduled))
})

test("retrying a cleared step with a later dispatch time cannot restore it", async t => {
  const { f, start, end } = await setup(t)
  await start("cleared")
  f.events.emit("event", { type: "session.retry.scheduled", data: { sessionID: "one", assistantMessageID: "cleared" } })
  await setImmediate()
  assert.match(await f.rpc.clearStats(confirm), /^Routing history cleared/)
  const key = historyKeys(f).find(key => key.includes(":day:"))
  assert.equal(f.store.get(key), false)
  await f.restart()
  f.time("06:03")
  await start("cleared")
  await end("cleared")
  const h = open(t, f.ctx, false)
  assert.deepEqual((await h.read()).rows, [])
  t.mock.timers.setTime(Date.parse("2026-12-25T00:00Z"))
  await h.read()
  assert.equal(f.store.has(key), false)
})

test("failed retry writes after restart invalidate stale evidence across a second restart", async t => {
  const { f, start, end, emit } = await setup(t)
  await start("retry")
  await f.restart()
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (value.outcome === "pending") throw new Error("write rejected")
    await set(key, value)
  }
  f.time("06:01")
  await emit("started", "retry", { model: parseRef("lab/third"), started: Date.now() })
  await f.restart()
  f.ctx.storage.set = set
  await end("retry")
  const report = await open(t, f.ctx, false).read()
  assert.equal(report.incomplete, true)
  assert.equal(report.rows[0].outcome, "unknown")
  assert.equal(report.rows[0].scheduled, false)
})

test("a retry with a different rule or a removed source cannot earn scheduled credit under the original", async t => {
  const { f, start, end } = await setup(t)
  await start("removed")
  await start("different")
  delete f.ctx.options.models["lab/main"]
  await f.restart()
  f.time("06:05")
  await start("removed")
  await end("removed")
  await start("different", "lab/second")
  await end("different")
  const { rows } = await open(t, f.ctx, false).read()
  assert.deepEqual(rows.map(r => r.serving).sort(), ["lab/main", "lab/third"])
  assert.ok(rows.every(r => r.outcome === "served" && r.preferred === "lab/main" && !r.scheduled))
})

test("lost event subscription marks new observations incomplete even after a clear", async t => {
  const { f, start } = await setup(t)
  const { subscribe } = f.ctx.event
  f.ctx.event.subscribe = options => {
    if (options.types.includes("session.step.started")) throw new Error("stream lost")
    return subscribe(options)
  }
  await f.restart()
  const h = open(t, f.ctx, false)
  assert.equal((await h.read()).incomplete, true)
  await f.rpc.clearStats(confirm)
  assert.equal((await h.read()).incomplete, false)
  await start("unobserved")
  assert.equal((await h.read()).incomplete, true)
})

test("replaying a completion settles the pending row after a transient terminal write failure", async t => {
  const { f, start, end } = await setup(t)
  const h = open(t, f.ctx, false)
  const { set } = f.ctx.storage
  await start("A")
  f.ctx.storage.set = async (key, value) => {
    if (value.outcome === "served") throw new Error("write rejected")
    await set(key, value)
  }
  await end("A")
  assert.equal((await h.read()).rows[0].outcome, "pending")
  f.ctx.storage.set = set
  await end("A")
  assert.equal((await h.read()).rows[0].outcome, "served")
})
