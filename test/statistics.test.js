import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { parseRef } from "../src/router.js"
import { fixture, window } from "./session-fixture.js"

const session = { sessionID: "one" }
const third = parseRef("lab/third")

async function setup(t) {
  const f = await fixture(t, {
    statistics: { enabled: true },
    schedules: { peak: { windows: [window] } },
    models: {
      "deepseek/pro": { schedule: "peak", fallbacks: ["deepseek/missing", "deepseek/fast"] },
      "deepseek/fast": { windows: [{ start: "05:00", end: "07:00" }], fallback: "lab/third" },
    },
  })
  f.catalogue.push(third)
  for (const [id, current] of Object.entries(f.sessions)) {
    Object.assign(current, { id, location: { ...f.ctx.location } })
  }
  async function emit(type, assistantMessageID, data) {
    f.events.emit("event", { type: "session.step." + type, data: {
      ...session, agent: "build", assistantMessageID, ...data,
    } })
    await setImmediate()
  }
  async function start(id, dispatch = {}) {
    const request = { ...session, agent: "build", kind: "primary", model: structuredClone(f.sessions.one.model) }
    await f.hooks.get("experimental.model.resolve")(request)
    assert.deepEqual(request.model, third)
    await emit("started", id, { started: Date.now(), model: request.model, prompt: "private-input", ...dispatch })
  }
  const end = (id, finish = "stop") => emit("ended", id, { finish, response: "private-output" })
  return { f, start, end, emit, stats: () => f.rpc.stats(session) }
}

test("the workspace report counts step outcomes and replaces pending once after restart", async t => {
  const { f, start, end, emit, stats } = await setup(t)
  await f.prompt()
  await start("private-tool")
  await end("private-tool", "tool-calls")
  await start("private-failure")
  await emit("failed", "private-failure", { error: "private-error" })
  await start("private-unknown", { model: undefined })
  await end("private-unknown")
  // A later hook dispatches to a different provider with the same model ID.
  await start("private-late", { model: parseRef("other/third") })
  const before = await stats()
  assert.doesNotMatch(before, /other\/third|private-|\/project/)
  assert.equal(await f.rpc.stats({ sessionID: "two" }), before)

  await f.restart()
  f.time("11:00")
  await end("private-late")
  const after = await stats()
  assert.doesNotMatch(after, /Pending|private-|\/project/)
  for (const [report, fourth] of [[before, "Pending"], [after, "other/third"]]) {
    const lines = report.split("\n")
    for (const label of ["lab/third", "Unknown", "Failed", fourth, "Scheduled fallback"]) {
      assert.ok(lines.includes(label + "  1/4 (25%)"), report)
    }
  }
  await f.restart()
  await end("private-late")
  assert.equal(await stats(), after)
})

test("reading a nested fallback leaves the pin and pause intact and makes no model requests", async t => {
  const { f, start, end, stats } = await setup(t)
  await f.prompt()
  await start("scheduled")
  await end("scheduled")
  assert.match(await f.rpc.pause({ ...session, selection: "lab/third", spec: "1h" }), /Routing paused/)
  await start("paused")
  await end("paused")

  const list = t.mock.method(f.ctx.model, "list")
  const request = t.mock.fn()
  Object.assign(f.ctx.session, { context: request, prompt: request, generate: request, synthetic: request })
  const before = structuredClone(f.store)
  const report = await stats()
  assert.match(report, /peak/)
  assert.match(report, /deepseek\/pro/)
  assert.match(report, /06:00–10:00/)
  assert.doesNotMatch(report, /deepseek\/(fast|missing)/)
  assert.match(report, /lab\/third\s+2\/2 \(100%\)/)
  assert.match(report, /Scheduled fallback\s+1\/2 \(50%\)/)
  assert.equal(list.mock.callCount(), 0)
  assert.equal(request.mock.callCount(), 0)
  assert.deepEqual(f.switches, [{ ...session, model: third }])
  assert.deepEqual(f.sessions.one.model, third)
  assert.deepEqual(f.store, before)
})

test("statistics validate the session and workspace before reading history", async t => {
  const { f, stats } = await setup(t)
  await setImmediate() // Let the startup retention sweep finish.
  const scan = t.mock.method(f.ctx.storage, "scan")
  assert.match(await f.rpc.stats({ sessionID: "missing" }), /unavailable/i)
  t.mock.method(f.ctx.session, "get", async () => { throw new Error("private-session") }, { times: 1 })
  const unavailable = await stats()
  assert.match(unavailable, /unavailable/i)
  assert.doesNotMatch(unavailable, /private-/)
  f.sessions.one.location.workspaceID = "another"
  assert.match(await stats(), /unavailable/i)
  f.ctx.location.workspaceID = "another"
  assert.match(await stats(), /unavailable/i)
  assert.equal(scan.mock.callCount(), 0)
})

test("empty, incomplete, unavailable and disabled history remain distinct", async t => {
  const { f, emit, stats } = await setup(t)
  const empty = await stats()
  assert.match(empty, /No observations/i)
  assert.doesNotMatch(empty, /%/)
  await emit("started", undefined, { started: Date.now() })
  assert.match(await stats(), /incomplete/i)
  const scan = t.mock.method(f.ctx.storage, "scan", async () => { throw new Error("private-storage") })
  const unavailable = await stats()
  assert.match(unavailable, /unavailable/i)
  assert.doesNotMatch(unavailable, /private-|%|No observations/i)
  scan.mock.restore()
  delete f.ctx.options.statistics
  await f.restart()
  assert.match(await stats(), /disabled/i)
})

test("a transient report read failure does not mark seven days of history incomplete", async t => {
  const { f, stats } = await setup(t)
  const before = await stats()
  t.mock.method(f.ctx.storage, "scan", async () => { throw new Error("offline") }, { times: 1 })
  assert.match(await stats(), /unavailable/i)
  assert.equal(await stats(), before)
})
