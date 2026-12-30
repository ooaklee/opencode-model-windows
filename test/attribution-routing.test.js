import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { createPlugin } from "../src/plugin.js"
import { key, label, parseRef } from "../src/router.js"
import { a, b, c, fixture, window } from "./session-fixture.js"

const local = parseRef("deepseek/third")
const peak = { preferred: "deepseek/pro", schedule: undefined, window: "06:00–10:00", timezone: "UTC", outcome: "served" }

async function setup(t, options) {
  const rows = new Map()
  const plugin = createPlugin(undefined, ({ id, preferred, schedule, window, timezone, serving, outcome, scheduled }) => {
    rows.set(id, { preferred, schedule, window, timezone, serving, outcome, scheduled })
  })
  const f = await fixture(t, options, plugin)
  f.catalogue.push({ ...local, enabled: true, variants: [] })
  const list = t.mock.method(f.ctx.model, "list")
  const sessionID = "one"
  Object.assign(f.sessions.one, { id: sessionID, location: f.ctx.location })

  async function emit(type, data) {
    f.events.emit("event", { type, created: Date.now(), data: { sessionID, ...data } })
    await setImmediate()
  }
  async function start(assistantMessageID, expected) {
    const request = { sessionID, kind: "primary", agent: "build", model: structuredClone(f.sessions.one.model) }
    await f.hooks.get("experimental.model.resolve")(request)
    assert.deepEqual(request.model, expected)
    await emit("session.step.started", { assistantMessageID, agent: request.agent, model: request.model, started: Date.now() })
  }
  const end = (assistantMessageID, finish = "stop") => emit("session.step.ended", { assistantMessageID, finish })
  return { f, list, start, end, emit, rows: () => [...rows.values()] }
}

for (const target of [local, b]) {
  test(`ordered nested routing credits only ${key(target)} under the original schedule`, async t => {
    const crossProvider = target === b
    const { f, list, start, end, rows } = await setup(t, {
      crossProvider,
      schedules: { peak: { windows: [window] } },
      models: {
        "deepseek/pro": { schedule: "peak", fallbacks: ["deepseek/missing", "deepseek/fast"] },
        "deepseek/fast": { windows: [{ start: "05:00", end: "07:00" }], fallback: label(target) },
      },
    })
    if (crossProvider) await f.prompt()
    assert.deepEqual(f.sessions.one.model, crossProvider ? b : a)
    assert.deepEqual(rows(), [])
    await start("answer", target)
    assert.equal(rows().length, 1)
    assert.equal(rows()[0].outcome, "pending")
    await end("answer")
    assert.equal(list.mock.callCount(), 1)
    assert.deepEqual(rows(), [{ ...peak, schedule: "peak", serving: key(target), scheduled: true }])
  })
}

test("a paused local route records the original model without crediting the fallback", async t => {
  const { f, list, start, end, rows } = await setup(t, {
    crossProvider: false, models: { "deepseek/pro": { windows: [window], fallback: label(local) } },
  })
  await f.rpc.pause({ sessionID: "one", selection: label(a), spec: "1m" })
  await start("paused", a)
  await end("paused")
  assert.equal(list.mock.callCount(), 0)
  f.time("06:01")
  await start("resumed", local)
  await end("resumed")
  assert.deepEqual(rows(), [
    { ...peak, serving: "deepseek/pro", scheduled: false },
    { ...peak, serving: "deepseek/third", scheduled: true },
  ])
})

test("a preview and a switch add no steps, and a paused pin alone earns no substitution", async t => {
  const { f, start, end, emit, rows } = await setup(t)
  const panel = await f.rpc.panel({ sessionID: "one" })
  assert.equal(panel.predicted, label(b))
  await f.prompt()
  assert.deepEqual(rows(), [])
  await start("switched", b)
  await end("switched")
  await emit("session.execution.succeeded")
  f.time("06:01")
  const reply = await f.rpc.pause({ sessionID: "one", selection: label(b), spec: "1h" })
  assert.match(reply, /Routing paused/)
  await f.prompt()
  await start("paused", b)
  await end("paused")
  assert.deepEqual(rows(), [
    { ...peak, serving: "zai/glm", scheduled: true },
    { ...peak, serving: "zai/glm", scheduled: false },
  ])
})

test("tool steps inherit the original preference but a pin kept past the window earns no substitution", async t => {
  const { f, list, start, end, rows } = await setup(t)
  await f.prompt()
  for (const id of ["tool-one", "tool-two"]) {
    await start(id, b)
    await end(id, "tool-calls")
  }
  f.time("10:00")
  await start("answer", b)
  await end("answer")
  assert.equal(list.mock.callCount(), 1)
  assert.deepEqual(f.switches, [{ sessionID: "one", model: b }])
  assert.deepEqual(rows(), [
    { ...peak, serving: "zai/glm", scheduled: true },
    { ...peak, serving: "zai/glm", scheduled: true },
    { ...peak, window: undefined, serving: "zai/glm", scheduled: false },
  ])
})

test("manual reselection releases the fallback for future steps while a late completion keeps its source", async t => {
  const { f, start, end, rows } = await setup(t, { models: {
    "deepseek/pro": { windows: [window], fallback: label(b) },
    "zai/glm": { windows: [{ start: "12:00", end: "13:00" }], fallback: "zai/backup" },
  } })
  await f.prompt()
  await start("original", b)
  await f.ctx.session.switchModel({ sessionID: "one", model: c })
  await f.ctx.session.switchModel({ sessionID: "one", model: b })
  await setImmediate()
  f.time("06:01")
  await start("manual", b)
  await end("manual")
  await end("original")
  assert.deepEqual(rows(), [
    { ...peak, serving: "zai/glm", scheduled: true },
    { ...peak, preferred: "zai/glm", window: undefined, serving: "zai/glm", scheduled: false },
  ])
})

test("pausing during a tool loop suspends attribution even without another prompt hook", async t => {
  const { f, start, end, rows } = await setup(t)
  await f.prompt()
  await start("tool", b)
  await end("tool", "tool-calls")
  await f.rpc.pause({ sessionID: "one", selection: label(b), spec: "1h" })
  await start("after-pause", b)
  await end("after-pause")
  assert.deepEqual(rows().map(row => [row.preferred, row.scheduled]), [
    ["deepseek/pro", true], ["deepseek/pro", false],
  ])
})

test("a retained cross-provider pin does not prove a new decision in the next peak window", async t => {
  const { f, start, end, rows } = await setup(t, { models: {
    "deepseek/pro": { windows: [window, { start: "11:00", end: "12:00" }], fallback: label(b) },
  } })
  await f.prompt()
  await start("tool", b)
  await end("tool", "tool-calls")
  f.time("11:30")
  await start("retained", b)
  await end("retained")
  assert.deepEqual(rows().map(row => [row.window, row.scheduled]), [
    ["06:00–10:00", true], ["11:00–12:00", false],
  ])
})

test("allow mode cannot credit a pin carried over an intervening allowed period", async t => {
  const { f, start, end, rows } = await setup(t, { models: {
    "deepseek/pro": { mode: "allow", windows: [{ start: "07:00", end: "08:00" }], fallback: label(b) },
  } })
  await f.prompt()
  await start("tool", b)
  await end("tool", "tool-calls")
  f.time("08:01")
  await start("retained", b)
  await end("retained")
  assert.deepEqual(rows().map(row => row.scheduled), [true, false])
})

for (const action of ["pause", "reselect"]) {
  test(action + " during a catalogue lookup invalidates the earlier pin decision", async t => {
    const { f, start, end, rows, list } = await setup(t)
    await f.prompt()
    list.mock.mockImplementationOnce(async () => {
      if (action === "pause") {
        await f.rpc.pause({ sessionID: "one", selection: label(b), spec: "1h" })
      } else {
        for (const model of [c, b]) await f.ctx.session.switchModel({ sessionID: "one", model })
        await setImmediate()
      }
      return { data: f.catalogue }
    })
    await f.prompt()
    await start("after", b)
    await end("after")
    assert.deepEqual(rows(), action === "pause" ? [{ ...peak, serving: key(b), scheduled: false }] : [])
  })
}

for (const delivery of ["queue", "busy"]) {
  test(delivery + " after restart recovers the original preference without renewing the decision", async t => {
    const { f, start, end, rows } = await setup(t)
    await f.prompt()
    await f.restart()
    if (delivery === "busy") f.sessions.one.time.busy = Date.now()
    await f.prompt("one", delivery === "queue" ? "queue" : "steer")
    await start("after", b)
    await end("after")
    assert.deepEqual(rows(), [{ ...peak, serving: key(b), scheduled: false }])
  })
}

test("an interrupted nested route needs a fresh decision before regaining credit", async t => {
  const { f, start, end, rows } = await setup(t, { models: {
    "deepseek/pro": { windows: [window], fallback: "deepseek/fast" },
    "deepseek/fast": { windows: [{ start: "06:00", end: "07:00" }, { start: "08:00", end: "09:00" }], fallback: label(b) },
  } })
  await f.prompt()
  for (const time of ["06:00", "07:01", "08:01"]) {
    f.time(time)
    await start(time, b)
    await end(time, "tool-calls")
  }
  assert.deepEqual(rows().map(row => row.scheduled), [true, false, false])
})
