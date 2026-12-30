import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { createPlugin } from "../src/plugin.js"
import { parseRef } from "../src/router.js"
import { fixture } from "./session-fixture.js"

const window = { start: "06:00", end: "10:00" }
const source = "lab/main"
const target = "lab/other"
const rule = { windows: [window], fallback: target }

async function setup(t, models = { [source]: rule }, schedules = {}) {
  const updates = []
  const f = await fixture(t, { models, schedules, crossProvider: false },
    createPlugin(undefined, row => updates.push(row)))
  f.catalogue.push(parseRef(target), parseRef("lab/third"))
  const agent = "worker"
  async function resolve(name = source, sessionID = "one", kind = "primary") {
    const event = { model: parseRef(name), sessionID, agent, kind }
    await f.hooks.get("experimental.model.resolve")(event)
    return event.model
  }
  async function emit(type, assistantMessageID, extra = {}) {
    const data = { sessionID: "one", agent, assistantMessageID, ...extra }
    f.events.emit("event", { type: "session.step." + type, data })
    await setImmediate()
  }
  return {
    f, updates, resolve,
    start: (id, model, fields) => emit("started", id, { model, started: Date.now(), ...fields }),
    end: (id, fields) => emit("ended", id, { finish: "stop", ...fields }),
    async retry(assistantMessageID) {
      f.events.emit("event", { type: "session.retry.scheduled", data: { sessionID: "one", assistantMessageID } })
      await setImmediate()
    },
    fail: id => emit("failed", id, { error: { message: "private-error" } }),
  }
}

test("B completes before A across the window boundary, including replay of both event pairs", async t => {
  const { f, resolve, start, end, updates } = await setup(t, {
    [source]: { schedule: "peak", fallback: target },
    "lab/second": { schedule: "peak", fallback: "lab/third" },
  }, { peak: { windows: [window] } })
  f.time("09:59:58")
  const first = await resolve()
  await start("A", first)
  f.time("09:59:59")
  const second = await resolve("lab/second")
  await start("B", second)
  await end("B")
  f.time("10:00")
  await end("A")
  await start("A", first)
  await end("A")
  await start("B", second)
  await end("B")
  assert.equal(updates.length, 4)
  const [a, b, finalB, finalA] = updates
  assert.notEqual(a.id, b.id)
  assert.equal(a.outcome, "pending")
  assert.equal(b.outcome, "pending")
  assert.equal(a.preferred, source)
  assert.equal(b.preferred, "lab/second")
  assert.equal(a.schedule, "peak")
  assert.equal(a.window, "06:00–10:00")
  assert.deepEqual(finalA, { ...a, outcome: "served", serving: target, scheduled: true })
  assert.deepEqual(finalB, { ...b, outcome: "served", serving: "lab/third", scheduled: true })
})

test("scope IDs by workspace and session, omit host payloads, distinguish unknown and failed", async t => {
  const { f, updates, start, end, fail, resolve } = await setup(t)
  const id = "msg-private"
  await resolve()
  await start(id, undefined, { credentialID: "private-key" })
  await start(id, await resolve(source, "two"), { sessionID: "two" })
  await end(id, { native: { content: "private-response" }, files: ["private-file"] })
  await end(id, { sessionID: "two" })
  await start("failed", await resolve())
  await fail("failed")
  await fail("failed")
  assert.deepEqual(updates.map(u => u.outcome), ["pending", "pending", "unknown", "served", "pending", "failed"])
  assert.notEqual(updates[0].id, updates[1].id)
  assert.equal(updates[0].id, updates[2].id)
  assert.equal(updates[2].scheduled, false)
  assert.equal(updates[5].scheduled, false)
  assert.equal(updates[5].serving, undefined)
  assert.doesNotMatch(JSON.stringify(updates), /private|\/project|"one"|"two"/)
  await f.restart()
  await start(id, await resolve())
  assert.equal(updates.at(-1).id, updates[0].id)
  f.ctx.location.workspaceID = "private-other-workspace"
  await f.restart()
  await start(id, await resolve())
  assert.notEqual(updates.at(-1).id, updates[0].id)
  assert.notEqual(updates.at(-1).workspace, updates[0].workspace)
})

test("credit the actual model without assuming that the scheduled route won", async t => {
  const { f, resolve, start, end, updates } = await setup(t)
  const intended = await resolve()
  intended.id = "third"
  await start("different", intended)
  await end("different")
  assert.equal(updates.at(-1).serving, "lab/third")
  assert.equal(updates.at(-1).scheduled, false)
  f.time("11:00")
  const preferred = await resolve()
  preferred.id = "third"
  await start("outside", preferred)
  await end("outside")
  assert.equal(updates.at(-1).preferred, source)
  assert.equal(updates.at(-1).serving, "lab/third")
  assert.equal(updates.at(-1).scheduled, false)
})

test("use dispatch time for first matching overnight weekday, exclusions and allow mode", async t => {
  const { f, resolve, start, end, updates } = await setup(t, {
    [source]: {
      timezone: "Asia/Tokyo", excludeDates: ["2026-12-19"], fallback: target,
      windows: [
        { days: ["thu"], start: "22:00", end: "02:00" },
        { days: ["fri"], start: "22:00", end: "02:00" },
        { start: "00:00", end: "01:00" },
      ],
    },
    "lab/allowed": { mode: "allow", windows: [window], fallback: target },
  })
  f.time("14:59:59")
  const first = await resolve()
  f.time("15:00")
  await start("excluded", first)
  await end("excluded")
  assert.equal(updates.at(-1).excluded, true)
  assert.equal(updates.at(-1).window, undefined)
  assert.equal(updates.at(-1).scheduled, false)
  f.time("15:30")
  await start("allow", await resolve("lab/allowed"))
  await end("allow")
  assert.equal(updates.at(-1).mode, "allow")
  assert.equal(updates.at(-1).window, undefined)
  assert.equal(updates.at(-1).scheduled, true)
  t.mock.timers.setTime(Date.parse("2026-12-24T15:30Z"))
  await start("overnight", await resolve())
  await end("overnight")
  assert.equal(updates.at(-1).timezone, "Asia/Tokyo")
  assert.equal(updates.at(-1).window, "22:00–02:00")
  assert.deepEqual(updates.at(-1).days, ["thu"])
})

test("a retry with a new resolution and the same ID cannot steal the next tool step", async t => {
  const { f, resolve, start, retry, end, updates } = await setup(t)
  await start("a", await resolve())
  await retry("a")
  f.time("06:02")
  await start("a", await resolve())
  await end("a", { finish: "tool-calls" })
  f.time("10:01")
  await start("b", await resolve())
  await end("b")
  assert.deepEqual(updates.map(u => u.outcome), ["pending", "served", "pending", "served"])
  assert.equal(updates[3].serving, source)
  assert.equal(updates[3].scheduled, false)
})

test("missing event identity flags incomplete coverage and never fabricates a step", async t => {
  const { resolve, start, end, updates } = await setup(t)
  await start(undefined, await resolve())
  await end("unrelated")
  assert.deepEqual(updates, [{ incomplete: true }])
})

test("auxiliary and unconfigured requests produce no observations", async t => {
  const { f, resolve, start, end, updates } = await setup(t)
  for (const kind of ["title", "compaction", "generate"]) {
    await start(kind, await resolve(source, "one", kind))
    await end(kind)
  }
  await start("unconfigured", await resolve(target))
  await end("unconfigured")
  assert.deepEqual(updates, [])
  assert.equal(f.store.size, 0)
})

test("observer failure cannot disrupt routing or the session event listener", async t => {
  const f = await fixture(t, {}, createPlugin(undefined, () => { throw new Error("observer failed") }))
  await f.prompt()
  f.events.emit("event", { type: "session.step.started", data: { sessionID: "one" } })
  await setImmediate()
  f.time("10:00")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, parseRef("deepseek/pro#high"))
})

test("the default plugin registers no step subscription", async t => {
  const f = await fixture(t)
  const subscribe = t.mock.method(f.ctx.event, "subscribe")
  await f.restart()
  assert.equal(subscribe.mock.callCount(), 1)
  assert.deepEqual(subscribe.mock.calls[0].arguments[0].types, ["session.deleted", "session.model.selected"])
})

test("an unmatched start before a decision cannot take ownership of it", async t => {
  const { resolve, start, end, updates } = await setup(t)
  const model = await resolve()
  await start("earlier", model, { started: Date.now() - 1 })
  await end("earlier")
  await start("current", model)
  await end("current")
  assert.deepEqual(updates[0], { incomplete: true })
  assert.deepEqual(updates.slice(1).map(row => row.outcome), ["pending", "served"])
})

test("missing workspace identity reports a gap without observing steps or altering routing", async t => {
  const { f, resolve, updates } = await setup(t)
  delete f.ctx.location
  await f.restart()
  assert.deepEqual(await resolve(), parseRef(target))
  assert.deepEqual(updates, [{ incomplete: true }])
})

test("two starts queued in one clock tick keep their distinct routing decisions", async t => {
  const { resolve, start, end, updates } = await setup(t, {
    [source]: rule,
    "lab/second": { windows: [window], fallback: "lab/third" },
  })
  const first = await resolve()
  const second = await resolve("lab/second")
  await start("A", first)
  await start("B", second)
  await end("B")
  await end("A")
  assert.deepEqual(updates.filter(row => row.outcome === "served").map(row => [row.preferred, row.serving]), [
    ["lab/second", "lab/third"], [source, target],
  ])
})

test("a retried step keeps the original group but uses the final attempt's confirmed model", async t => {
  const { f, resolve, start, retry, end, updates } = await setup(t)
  const model = await resolve()
  await start("same", model)
  await retry("same")
  f.time("10:01")
  const latest = await resolve()
  await start("same", latest)
  await end("same")
  assert.equal(updates.length, 2)
  assert.deepEqual(updates[1], { ...updates[0], serving: source, outcome: "served", scheduled: false })
})

test("completion without a matching start reports incomplete coverage", async t => {
  const { resolve, end, updates } = await setup(t)
  await resolve()
  await end("no-start")
  assert.deepEqual(updates, [{ incomplete: true }])
})

test("ambiguous resolutions for a shared fallback flag a gap instead of guessing the preferred model", async t => {
  const { resolve, start, end, updates } = await setup(t, { [source]: rule, "lab/second": rule })
  const model = await resolve()
  await resolve("lab/second")
  await start("ambiguous", model)
  await end("ambiguous")
  assert.deepEqual(updates, [{ incomplete: true }])
})

test("a new dispatch without another resolution cannot confirm the old fallback", async t => {
  const { f, resolve, start, end, updates } = await setup(t)
  await start("retry", await resolve())
  f.time("06:02")
  await start("retry", parseRef("lab/third"))
  await end("retry")
  assert.deepEqual(updates.at(-1), { ...updates[0], outcome: "served", serving: "lab/third", scheduled: false })
})

test("editing the input configuration after dispatch does not move the completion", async t => {
  const windows = [{ ...window, days: ["fri"] }]
  const { resolve, start, end, updates } = await setup(t, {
    [source]: { schedule: "peak", fallback: target },
  }, { peak: { windows } })
  await start("a", await resolve())
  windows[0].days[0] = "mon"
  windows[0].end = "08:00"
  await end("a")
  assert.deepEqual(updates[1].days, ["fri"])
  assert.equal(updates[1].window, "06:00–10:00")
})

test("a retry without a resolution cannot consume a different step's decision", async t => {
  const { f, resolve, start, end, updates } = await setup(t, {
    [source]: rule, "lab/second": { windows: [window], fallback: "lab/third" },
  })
  const first = await resolve()
  await start("A", first)
  f.time("06:02")
  const second = await resolve("lab/second")
  await start("A", first)
  await start("B", second)
  await end("B")
  await end("A")
  assert.deepEqual(updates.filter(row => row.outcome === "served").map(row => [row.serving, row.scheduled]), [
    ["lab/third", true], [target, true],
  ])
})

test("a delayed retry updates its serving model even with a newer decision waiting", async t => {
  const { f, resolve, start, end, updates } = await setup(t)
  await start("A", await resolve())
  f.time("06:02")
  const second = await resolve()
  await start("A", parseRef("lab/third"), { started: Date.now() - 60000 })
  await start("B", second)
  await end("B")
  await end("A")
  assert.equal(updates.at(-1).serving, "lab/third")
  assert.equal(updates.at(-1).scheduled, false)
})

test("an overlapping unconfigured dispatch cannot take the primary decision", async t => {
  const { resolve, start, end, updates } = await setup(t)
  const first = await resolve()
  const other = await resolve("lab/third")
  await start("unconfigured", other)
  await end("unconfigured")
  await start("configured", first)
  await end("configured")
  assert.deepEqual(updates.map(row => row.outcome), ["pending", "served"])
  assert.equal(updates.at(-1).serving, target)
  assert.equal(updates.at(-1).scheduled, true)
})

test("an indistinguishable compaction and primary dispatch report incomplete coverage", async t => {
  const { resolve, start, end, fail, updates } = await setup(t)
  const first = await resolve()
  const compaction = await resolve(target, "one", "compaction")
  await start("other", compaction)
  await end("other")
  await start("primary", first)
  await fail("primary")
  assert.deepEqual(updates, [{ incomplete: true }])
})

test("an orphan completion cannot leak a stale decision to a later dispatch", async t => {
  const { resolve, start, end, updates } = await setup(t)
  const first = await resolve()
  await end("orphan")
  await start("orphan", first)
  await start("other", await resolve(target))
  await end("other")
  assert.deepEqual(updates, [{ incomplete: true }])
})

test("conflicting dispatches at the same instant cannot confirm a serving model", async t => {
  const { resolve, start, end, updates } = await setup(t)
  const model = await resolve()
  await start("A", model)
  await start("A", model)
  await start("A", parseRef("lab/third"))
  await end("A")
  assert.deepEqual(updates, [updates[0], { ...updates[0], outcome: "unknown" }])
})

test("a repeated start cannot swallow a queued step with the same preferred and serving model", async t => {
  const { f, resolve, start, end, updates } = await setup(t)
  const first = await resolve()
  await start("A", first)
  f.time("06:02")
  const second = await resolve()
  await start("A", first)
  await start("B", second)
  await end("B")
  await end("A")
  assert.deepEqual(updates.map(row => row.outcome), ["pending", "pending", "served", "served"])
  assert.equal(updates[2].id, updates[1].id)
  assert.equal(updates[3].id, updates[0].id)
})

test("a retry cannot claim a resolution queued before the retry was scheduled", async t => {
  const { f, resolve, start, retry, end, updates } = await setup(t)
  const first = await resolve()
  await start("A", first)
  f.time("06:02")
  const second = await resolve()
  await retry("A")
  await start("A", first)
  await start("B", second)
  await end("A")
  await end("B")
  assert.deepEqual(updates.map(row => row.outcome), ["pending", "pending", "served", "served"])
})

test("overflow cannot give an evicted auxiliary dispatch credit for a later primary", async t => {
  const { f, resolve, start, end, updates } = await setup(t)
  const auxiliary = await resolve(target, "one", "compaction")
  for (let i = 0; i < 15; i++) await resolve("lab/third")
  await resolve()
  await start("delayed", auxiliary)
  await end("delayed")
  assert.deepEqual(updates, [{ incomplete: true }])

  f.events.emit("event", { type: "session.execution.succeeded", data: { sessionID: "one" } })
  await setImmediate()
  await start("next", await resolve())
  await end("next")
  assert.equal(updates.at(-1).scheduled, true)
})
