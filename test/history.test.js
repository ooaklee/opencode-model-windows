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
    f.events.emit("event", { type: "session." + type, data: {
      sessionID: "one", agent: "worker", assistantMessageID, ...extra,
    } })
    await setImmediate()
  }
  const retry = id => emit("retry.scheduled", id)
  async function resolve(source = "lab/main") {
    const event = { model: parseRef(source), sessionID: "one", agent: "worker", kind: "primary" }
    await f.hooks.get("experimental.model.resolve")(event)
    return event.model
  }
  const dispatch = (id, model) => emit("step.started", id, {
    model, started: Date.now(), prompt: "secret-text", url: "https://private",
  })
  async function start(id, source) {
    const model = await resolve(source)
    await dispatch(id, model)
    return model
  }
  const end = id => emit("step.ended", id, { finish: "stop", response: "secret-response" })
  return { f, resolve, dispatch, start, retry, end }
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
  assert.equal(report.incomplete, false)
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
  const cleared = await h.read()
  assert.deepEqual(cleared.rows, [])
  assert.equal(cleared.incomplete, false)
  await start("new")
  await end("new")
  assert.equal((await h.read()).rows.length, 1)
})

test("conflicting dispatches cannot earn credit and a retry after restart can change the serving model", async t => {
  const { f, start, dispatch, end } = await setup(t)
  await start("conflict")
  await dispatch("conflict", parseRef("lab/third"))
  await end("conflict")
  f.time("06:02")
  await start("retry")
  await f.restart()
  f.time("06:03")
  await dispatch("retry", parseRef("lab/third"))
  await end("retry")
  await dispatch("unrelated", parseRef("lab/third"))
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
  const { f, start, end, dispatch } = await setup(t)
  await dispatch()
  await f.restart()
  const reader = open(t, f.ctx, false)
  assert.equal((await reader.read()).incomplete, true)
  t.mock.timers.setTime(Date.parse("2026-12-19T06:00Z"))
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (key.includes(":day:") && !key.endsWith(":gap")) throw new Error("private-credential")
    return set(key, value)
  }
  const model = await start("lost", "lab/second")
  assert.equal(model.id, "third")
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
  const { f, start, end, dispatch } = await setup(t)
  await start("retry")
  const h = open(t, f.ctx, false)
  await h.read()
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (value.outcome === "pending") throw new Error("temporary outage")
    await set(key, value)
  }
  f.time("06:01")
  await dispatch("retry", parseRef("lab/third"))
  await end("retry")
  const report = await h.read()
  assert.equal(report.incomplete, true)
  assert.equal(report.rows[0].outcome, "unknown")
  assert.equal(report.rows[0].scheduled, false)
})

test("a delayed or replayed completion after restart preserves the next decision in the same session", async t => {
  const { f, start, end, resolve, dispatch } = await setup(t)
  await start("A")
  await start("B", "lab/second")
  await end("B")
  await f.restart()
  f.time("06:02")
  const model = await resolve()
  await end("A")
  await end("B")
  await dispatch("C", model)
  await end("C")
  const report = await open(t, f.ctx, false).read()
  assert.equal(report.rows.length, 3)
  assert.equal(report.incomplete, false)
  assert.ok(report.rows.every(row => row.outcome === "served" && row.scheduled))
})

test("retrying a cleared step with a later dispatch time cannot restore it", async t => {
  const { f, start, retry, end } = await setup(t)
  await start("cleared")
  await retry("cleared")
  assert.match(await f.rpc.clearStats(confirm), /^Routing history cleared/)
  const key = historyKeys(f).find(key => key.includes(":day:"))
  assert.equal(f.store.get(key), false)
  await f.restart()
  f.time("06:03")
  await start("cleared")
  await end("cleared")
  const h = open(t, f.ctx, false)
  const cleared = await h.read()
  assert.deepEqual(cleared.rows, [])
  assert.equal(cleared.incomplete, false)
  t.mock.timers.setTime(Date.parse("2026-12-25T00:00Z"))
  assert.equal((await h.read()).incomplete, false)
  assert.equal(f.store.has(key), false)
})

for (const nextDay of [false, true]) {
  const when = nextDay ? "the next day with another restart" : "the same day"
  test("a failed retry lookup cannot credit the original dispatch on " + when, async t => {
    const { f, start, retry, dispatch, end } = await setup(t)
    await start("A")
    await retry("A")
    await f.restart()
    if (nextDay) t.mock.timers.setTime(Date.parse("2026-12-19T06:03Z"))
    else f.time("06:03")
    const { get } = f.ctx.storage
    let failed = false
    f.ctx.storage.get = async key => {
      if (!failed && key.includes(":day:")) {
        failed = true
        throw new Error("read failed")
      }
      return get(key)
    }
    await dispatch("A", parseRef("lab/third"))
    if (nextDay) await f.restart()
    f.ctx.storage.get = get
    assert.equal(failed, true)
    await end("A")
    await f.restart()
    const report = await f.rpc.stats({ sessionID: "one" })
    assert.doesNotMatch(report, /lab\/other\s+1\/1|Scheduled fallback\s+1\/1/)
    assert.match(report, /Incomplete coverage/)
    assert.match(report, /Unknown\s+1\/1/)
    assert.match(report, /Scheduled fallback\s+0\/1/)
  })
}

for (const clear of [false, true]) {
  test("a " + (clear ? "cleared" : "pending") + " retry after restart preserves a new step's decision", async t => {
    const { f, start, retry, resolve, dispatch, end } = await setup(t)
    const a = await start("A")
    await retry("A")
    if (clear) assert.match(await f.rpc.clearStats(confirm), /^Routing history cleared/)
    await f.restart()
    f.time("06:03")
    const b = await resolve("lab/second")
    f.time("06:04")
    await dispatch("A", a)
    f.time("06:05")
    await dispatch("B", b)
    await end("B")
    f.time("10:01")
    await end("A")
    await f.restart()
    const { rows, incomplete } = await open(t, f.ctx, false).read()
    assert.equal(rows.length, clear ? 1 : 2)
    assert.equal(rows.some(row => row.preferred === "lab/main"), !clear)
    const fresh = rows.find(row => row.preferred === "lab/second")
    assert.equal(fresh?.serving, "lab/third")
    assert.equal(fresh.scheduled, true)
    assert.equal(incomplete, false)
  })
}

for (const when of ["before", "after"]) {
  test("a retry scheduled " + when + " restart can consume its own fresh resolution", async t => {
    const { f, resolve, dispatch, start, retry, end } = await setup(t)
    await resolve()
    await dispatch("A", parseRef("lab/main")) // A later hook overrode the scheduled fallback.
    if (when === "before") await retry("A")
    await f.restart()
    if (when === "after") await retry("A")
    f.time("06:03")
    await start("A")
    await end("A")
    f.time("06:04")
    await resolve("lab/second")
    await dispatch("B", parseRef("lab/other")) // Same target as A, different preference.
    await end("B")
    const { rows, incomplete } = await open(t, f.ctx, false).read()
    assert.equal(incomplete, false)
    assert.equal(rows.length, 2)
    assert.equal(rows.find(r => r.preferred === "lab/main")?.scheduled, true)
    assert.equal(rows.find(r => r.preferred === "lab/second")?.scheduled, false)
  })
}

for (const variant of ["high", "low", undefined]) {
  test("retry after restart checks the scheduled variant against " + (variant ?? "default"), async t => {
    const { f, start, dispatch, retry, end } = await setup(t)
    f.ctx.options.models["lab/main"].fallback = "lab/other#high"
    f.catalogue.find(m => m.id === "other").variants = [{ id: "high" }, { id: "low" }]
    await f.restart()
    assert.equal((await start("A")).variant, "high")
    await retry("A")
    await f.restart()
    f.time("06:02")
    await dispatch("A", { ...parseRef("lab/other"), variant })
    await end("A")
    const { rows, incomplete } = await open(t, f.ctx, false).read()
    assert.equal(incomplete, false)
    assert.equal(rows[0].serving, "lab/other")
    assert.equal(rows[0].scheduled, variant === "high")
    assert.ok(historyKeys(f).every(key => !Object.hasOwn(f.store.get(key), "variant")))
  })
}

test("a used retry marker cannot consume a later decision for the same route", async t => {
  const { f, start, resolve, dispatch, retry, end } = await setup(t)
  const a = await start("A")
  await retry("A")
  await f.restart()
  f.time("06:03")
  await dispatch("A", a)
  await f.restart()
  f.time("06:04")
  const b = await resolve()
  await dispatch("A", a)
  await dispatch("B", b)
  await end("B")
  await end("A")
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, false)
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.scheduled))
})

test("a resolution during a delayed lookup cannot change an earlier dispatch in the same millisecond", async t => {
  const { f, resolve, dispatch, end } = await setup(t)
  await resolve()
  const { get } = f.ctx.storage
  const delay = Promise.withResolvers()
  let waiting = false
  f.ctx.storage.get = async key => {
    if (key.includes(":day:")) {
      waiting = true
      await delay.promise
    }
    return get(key)
  }
  let b
  try {
    await dispatch("A", parseRef("lab/third"))
    assert.equal(waiting, true)
    b = await resolve("lab/second")
  } finally {
    f.ctx.storage.get = get
    delay.resolve()
  }
  await dispatch("B", b)
  await end("B")
  await end("A")
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, false)
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.serving === "lab/third"))
  assert.equal(rows.find(r => r.preferred === "lab/main")?.scheduled, false)
  assert.equal(rows.find(r => r.preferred === "lab/second")?.scheduled, true)
})

async function failedRetry(t) {
  const helpers = await setup(t)
  const { f, start, retry, dispatch } = helpers
  const a = await start("A")
  await retry("A")
  await f.restart()
  f.time("06:01")
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (value.outcome === "pending") throw new Error("write failed")
    return set(key, value)
  }
  await dispatch("A", a)
  f.ctx.storage.set = set
  await f.restart()
  return { ...helpers, a }
}

test("a failed retry write cannot leave a reusable retry flag after restart", async t => {
  const { f, a, resolve, dispatch, end } = await failedRetry(t)
  const b = await resolve()
  await dispatch("A", a)
  await dispatch("B", b)
  await end("A")
  await end("B")
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, true)
  assert.deepEqual(rows.map(r => r.outcome).sort(), ["served", "unknown"])
  assert.equal(rows.find(r => r.outcome === "served").scheduled, true)
})

for (const restart of [false, true]) {
  const when = restart ? "after another restart" : "immediately"
  test("a fresh retry after storage recovers consumes its own decision " + when, async t => {
    const { f, a, start, retry, resolve, dispatch, end } = await failedRetry(t)
    f.time("06:02")
    await retry("A")
    if (restart) await f.restart()
    await start("A")
    await end("A")
    f.time("06:03")
    await resolve("lab/second")
    await dispatch("B", a)
    await end("B")
    const { rows } = await open(t, f.ctx, false).read()
    assert.equal(rows.find(r => r.preferred === "lab/main")?.outcome, "unknown")
    assert.equal(rows.find(r => r.preferred === "lab/second")?.scheduled, false)
  })
}

test("a failed dispatch lookup cannot leave a stale resolution for the next step", async t => {
  const { f, start, retry, resolve, dispatch, end } = await setup(t)
  await start("A")
  await retry("A")
  await f.restart()
  f.time("06:01")
  const a = await resolve()
  const { get } = f.ctx.storage
  f.ctx.storage.get = async key => {
    if (key.includes(":day:")) throw new Error("read failed")
    return get(key)
  }
  await dispatch("A", a)
  f.ctx.storage.get = get
  await end("A")
  f.time("06:02")
  await resolve("lab/second")
  await dispatch("B", a) // A later hook selected the same model as A.
  await end("B")
  const { rows } = await open(t, f.ctx, false).read()
  assert.equal(rows.find(r => r.preferred === "lab/main")?.outcome, "unknown")
  assert.equal(rows.find(r => r.preferred === "lab/second")?.scheduled, false)
})

test("an ambiguous retry confirms service but cannot credit an earlier fallback", async t => {
  const { f, start, retry, resolve, dispatch, end } = await setup(t)
  await start("A")
  await retry("A")
  f.ctx.options.models["lab/main"].fallback = "lab/third"
  await f.restart()
  f.time("06:01")
  const model = await resolve("lab/main#high")
  await resolve("lab/main#low")
  await dispatch("A", model)
  await end("A")
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, true)
  assert.equal(rows[0].serving, "lab/third")
  assert.equal(rows[0].scheduled, false)
})

for (const problem of ["missing start", "invalid timestamp", "failed retry write", "invalid stored time"]) {
  test("a retry with " + problem + " cannot confirm the earlier dispatch", async t => {
    const { f, start, retry, dispatch, end } = await setup(t)
    await start("A")
    const { set } = f.ctx.storage
    if (problem === "failed retry write") f.ctx.storage.set = async (key, value) => {
      if (value.retry) throw new Error("write failed")
      return set(key, value)
    }
    if (problem === "missing start" || problem === "failed retry write") await retry("A")
    f.ctx.storage.set = set
    if (problem === "invalid stored time") {
      const row = [...f.store.values()].find(value => value.outcome === "pending")
      row.lastStart = Date.now() + 86400000
    }
    await f.restart()
    f.time("06:01")
    if (problem === "invalid stored time") await dispatch("A", parseRef("lab/third"))
    if (problem === "invalid timestamp") {
      f.events.emit("event", { type: "session.step.started", data: {
        sessionID: "one", assistantMessageID: "A", model: parseRef("lab/third"),
      } })
      await setImmediate()
    }
    await end("A")
    const { rows, incomplete } = await open(t, f.ctx, false).read()
    assert.equal(incomplete, true)
    assert.equal(rows[0].outcome, "unknown")
    assert.equal(rows[0].scheduled, false)
  })
}

test("an unmatched start cannot discard decisions made before its completion", async t => {
  const { f, resolve, dispatch, end } = await setup(t)
  const a = await resolve()
  await f.restart()
  await dispatch("A", a)
  const b = await resolve("lab/second")
  await end("A")
  await dispatch("B", b)
  await end("B")
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, true)
  assert.deepEqual(rows.map(r => r.preferred), ["lab/second"])
})

test("a missing pending row at completion leaves a persistent warning until the step expires", async t => {
  const { f, start, end } = await setup(t)
  await start("lost")
  const key = historyKeys(f).find(key => f.store.get(key)?.outcome === "pending")
  assert.ok(f.store.delete(key))
  await end("lost")
  await f.restart()
  assert.match(await f.rpc.stats({ sessionID: "one" }), /Incomplete coverage/)
  t.mock.timers.setTime(Date.parse("2026-12-25T00:00Z"))
  assert.match(await f.rpc.stats({ sessionID: "one" }), /No observations in this period/)
})

test("a late retry of an expired step does not create a coverage warning", async t => {
  const { f, start, dispatch, end } = await setup(t)
  await start("expired")
  t.mock.timers.setTime(Date.parse("2026-12-25T00:00Z"))
  await dispatch("expired", parseRef("lab/other"))
  await end("expired")
  assert.match(await f.rpc.stats({ sessionID: "one" }), /No observations in this period/)
})

test("a restart between primary resolution and dispatch cannot silently lose coverage", async t => {
  const { f, resolve, dispatch, end } = await setup(t)
  const model = await resolve()
  await f.restart()
  await dispatch("A", model)
  await end("A")
  await f.restart()
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, true)
  assert.deepEqual(rows, [])
})

test("an unrelated dispatch without a resolution does not create a coverage warning", async t => {
  const { f, dispatch, end } = await setup(t)
  await dispatch("untracked", parseRef("lab/unconfigured"))
  await end("untracked")
  const { rows, incomplete } = await open(t, f.ctx, false).read()
  assert.equal(incomplete, false)
  assert.deepEqual(rows, [])
})

test("failed retry writes after restart invalidate stale evidence across a second restart", async t => {
  const { f, start, end, dispatch } = await setup(t)
  await start("retry")
  await f.restart()
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (key, value) => {
    if (value.outcome === "pending") throw new Error("write rejected")
    await set(key, value)
  }
  f.time("06:01")
  await dispatch("retry", parseRef("lab/third"))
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
