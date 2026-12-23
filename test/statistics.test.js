import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { a, b, fixture, window } from "./session-fixture.js"

const tokens = { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const rates = { "deepseek/pro": { input: 2 }, "deepseek/backup": { input: 1 } }
const local = { providerID: "deepseek", id: "backup" }

async function setup(t, options = {}) {
  const f = await fixture(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "deepseek/backup" } },
    statistics: { enabled: true, rates: structuredClone(rates) },
    ...options,
  })
  f.catalogue.push(local)
  for (const [id, session] of Object.entries(f.sessions)) Object.assign(session, { id, location: f.ctx.location })
  f.ctx.storage.scan = async ({ prefix, after, limit }) => {
    const keys = [...f.store.keys()].filter(k => k.startsWith(prefix) && (!after || k > after)).sort()
    const entries = keys.slice(0, limit).map(key => ({ key, value: f.store.get(key) }))
    return { entries, next: keys.length > limit ? entries.at(-1).key : undefined }
  }
  const emit = (type, fields, created = Date.now()) => f.events.emit("event", {
    type, created, data: { sessionID: "one", ...fields },
  })
  async function resolve(sessionID = "one", kind = "primary") {
    const event = { model: structuredClone(f.sessions[sessionID].model), kind, sessionID, agent: "worker" }
    await f.hooks.get("experimental.model.resolve")(event)
    return event.model
  }
  function start(assistantMessageID, model = local, fields = {}) {
    emit("session.step.started", { assistantMessageID, agent: "worker", model, ...fields })
  }
  function end(assistantMessageID, fields = {}, created) {
    emit("session.step.ended", { assistantMessageID, finish: "stop", tokens, ...fields }, created)
  }
  async function report(period = "all") {
    await setImmediate()
    return f.rpc.stats({ sessionID: "one", period })
  }
  return { f, emit, resolve, start, end, report, clear: () => f.rpc.clearStats({ sessionID: "one" }) }
}

test("collection is off by default, including the event subscription", async t => {
  const { f, resolve, start, end, report } = await setup(t, { statistics: undefined })
  assert.equal(f.events.listenerCount("event"), 1)
  assert.deepEqual(await resolve(), local)
  start("msg")
  end("msg")
  assert.match(await report(), /disabled.*\nConfirmed substitutions: 0 /)
  assert.equal(f.store.size, 0)
})

test("the same completion is counted once across duplicate events, retry and restart", async t => {
  const { f, resolve, start, end, report } = await setup(t)
  const id = "msg-private"
  for (let n = 0; n < 2; n++) {
    await resolve()
    start(id)
    start(id)
    end(id, { native: { content: "private-reply", credentials: "api-key" }, files: ["private-file"] })
    end(id)
    assert.match(await report(), /Estimated savings: USD 0\.001\b/)
    f.ctx.options.statistics.rates["deepseek/pro"].input = 0
    await f.restart()
  }
  assert.equal(f.store.size, 1)
  assert.match(await report(), /Confirmed substitutions: 1 /)
  const [[key, value]] = f.store
  assert.doesNotMatch(key, /msg-private|one|project/)
  assert.deepEqual(value, {
    day: "2026-12-18", preferred: "deepseek/pro#high", serving: "deepseek/backup",
    currency: "USD", source: "Configured rates", difference: 0.001,
  })
})

test("a retry and a concurrent session count only their own successful usage", async t => {
  const { emit, resolve, start, end, report } = await setup(t)
  await Promise.all([resolve(), resolve("two")])
  start("shared")
  start("shared", local, { sessionID: "two" })
  emit("session.step.failed", { assistantMessageID: "shared", tokens })
  await setImmediate()
  await resolve()
  start("shared")
  end("shared", { sessionID: "two", tokens: { ...tokens, input: 2000 } })
  end("shared")
  const text = await report()
  assert.match(text, /Confirmed substitutions: 2 /)
  assert.match(text, /Estimated savings: USD 0\.003\b/)
})

test("requests without an attributed successful primary step never count", async t => {
  const { f, emit, resolve, start, end, report } = await setup(t)
  start("no-decision")
  end("no-decision")
  await resolve("one", "compaction")
  start("aux")
  end("aux")
  await resolve()
  end("no-start")
  for (const [id, model, fields] of [
    ["wrong-model", a], ["wrong-variant", { ...local, variant: "high" }],
    ["wrong-agent", local, { agent: "other" }], ["missing", null],
  ]) {
    await resolve()
    start(id, model, fields)
    end(id)
    await setImmediate()
  }
  await resolve()
  start("failed")
  emit("session.step.failed", { assistantMessageID: "failed", error: "secret" })
  end("failed")
  await setImmediate()
  await resolve()
  start("filter")
  end("filter", { finish: "content-filter" })
  await setImmediate()
  await resolve()
  start("aborted")
  emit("session.execution.interrupted")
  end("aborted")
  await setImmediate()
  await resolve()
  start("first")
  end("unrelated")
  end("first", { sessionID: "two" })
  assert.match(await report(), /Confirmed substitutions: 0 /)
  assert.equal(f.store.size, 0)
})

test("confirmed steps separate missing usage and missing prices from priced observations", async t => {
  const { resolve, start, end, report } = await setup(t)
  for (const [id, fields] of [
    ["unknown", { tokens: undefined }], ["no-price", { tokens: { ...tokens, output: 5 } }],
    ["success", { finish: "tool-calls" }], ["length", { finish: "length" }],
  ]) {
    await resolve()
    start(id)
    end(id, fields)
    await setImmediate()
  }
  const text = await report()
  assert.match(text, /Coverage: 2\/4 · Missing usage: 1 · Missing prices: 1/)
  assert.match(text, /Estimated savings: USD 0\.002\b/)
})

test("a foreign pin counts only when used, including later steps of the same execution", async t => {
  const { f, resolve, start, end, report, emit } = await setup(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } },
  })
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  assert.match(await report(), /Confirmed substitutions: 0 /)
  for (const id of ["tool", "answer"]) {
    assert.deepEqual(await resolve(), b)
    start(id, b)
    end(id)
    await setImmediate()
  }
  emit("session.execution.succeeded")
  await setImmediate()
  await resolve()
  start("manual", b)
  end("manual")
  assert.match(await report(), /deepseek\/pro#high -> zai\/glm#low: 0\/2 covered/)
})

test("the UTC period includes its first day and excludes earlier days", async t => {
  const { resolve, start, end, report } = await setup(t)
  for (const elapsed of [0, 6, 7, 29, 30]) {
    const id = "msg-" + elapsed
    await resolve()
    start(id)
    end(id, {}, Date.parse("2026-12-18T00:00:00Z") - 86400000 * elapsed)
    await setImmediate()
  }
  for (const [period, count] of [["today", 1], ["7d", 2], ["30d", 4], ["all", 5]]) {
    assert.ok((await report(period)).startsWith("Confirmed substitutions: " + count + " "))
  }
  assert.match(await report("90d"), /Unknown/)
})

test("clear is scoped, works when disabled, and paginates without deleting routing or pause state", async t => {
  const { f, resolve, start, end, report, clear } = await setup(t)
  for (let n = 0; n < 102; n++) {
    await resolve()
    start("msg" + n)
    end("msg" + n)
    await setImmediate()
  }
  assert.match(await report(), /Confirmed substitutions: 102 /)
  f.ctx.options.statistics.enabled = false
  await f.restart()
  const unrelated = new Map([["stats:1:elsewhere:xyz", {}], ["pause:one", 123], ["session:two", {}]])
  for (const [key, value] of unrelated) f.store.set(key, value)
  assert.match(await report(), /disabled.*\nConfirmed substitutions: 102 /)
  assert.match(await clear(), /cleared/)
  assert.deepEqual(f.store, unrelated)
  assert.match(await report(), /Confirmed substitutions: 0 /)
})

test("foreign session commands cannot read or erase local statistics", async t => {
  const { f, resolve, start, end, report, clear } = await setup(t)
  await resolve()
  start("msg")
  end("msg")
  f.sessions.one.location = { directory: "/other" }
  assert.match(await report(), /unavailable/)
  assert.match(await clear(), /unavailable/)
  assert.equal(f.store.size, 1)
})

test("storage failures never change routing or expose error details", async t => {
  const { f, resolve, start, end, report, clear } = await setup(t)
  f.ctx.storage.set = async () => { throw new Error("private token") }
  assert.deepEqual(await resolve(), local)
  start("msg")
  end("msg")
  assert.match(await report(), /incomplete/)
  assert.deepEqual(await resolve(), local)
  f.ctx.storage.scan = async () => { throw new Error("private token") }
  assert.equal(await report(), "Cannot read local routing statistics.")
  assert.equal(await clear(), "Could not clear all routing statistics. Try again.")
})

test("an unexpectedly closed statistics stream warns without changing routing", async t => {
  const { f, resolve, report } = await setup(t)
  const subscribe = f.ctx.event.subscribe
  f.ctx.event.subscribe = async function* (options) {
    if (!options.types.includes("session.step.started")) yield* subscribe(options)
  }
  await f.restart()
  assert.deepEqual(await resolve(), local)
  assert.match(await report(), /Collection unavailable/)
})

test("another plugin changing the proposed model cannot claim a substitution", async t => {
  const { resolve, start, end, report } = await setup(t)
  const model = await resolve()
  model.id = "overridden"
  start("msg", model)
  end("msg")
  assert.match(await report(), /Confirmed substitutions: 0 /)
})

test("locations sharing the same database report and clear only their own records", async t => {
  const { f, resolve, start, end, report, clear } = await setup(t)
  await resolve()
  start("msg")
  end("msg")
  assert.match(await report(), /Confirmed substitutions: 1 /)
  f.ctx.location.workspaceID = "another"
  await f.restart()
  assert.match(await report(), /Confirmed substitutions: 0 /)
  await resolve()
  start("second")
  end("second")
  assert.match(await report(), /Confirmed substitutions: 1 /)
  assert.equal(f.store.size, 2)
  assert.match(await clear(), /cleared/)
  assert.equal(f.store.size, 1)
  delete f.ctx.location.workspaceID
  await f.restart()
  assert.match(await report(), /Confirmed substitutions: 1 /)
})

test("damaged entries cannot inject text, inflate coverage or prevent a later reset", async t => {
  const { f, resolve, start, end, report, clear } = await setup(t)
  await resolve()
  start("msg")
  end("msg")
  await setImmediate()
  const [[id, record]] = f.store
  f.store.set(id + "broken", { ...record, serving: "private\ncommand" })
  f.store.set(id + "invalid-serving", { ...record, serving: "private-command" })
  f.store.set(id + "invalid-preferred", { ...record, preferred: "private/invalid#" })
  f.store.set(id + "unchanged", { ...record, preferred: record.serving + "#default" })
  f.store.set(id + "partial", { day: record.day })
  f.store.set(id + "currency", { ...record, currency: ["USD"] })
  const text = await report()
  assert.match(text, /incomplete/)
  assert.match(text, /Confirmed substitutions: 1 /)
  assert.doesNotMatch(text, /private/)
  f.ctx.storage.remove = t.mock.fn(f.ctx.storage.remove)
  f.ctx.storage.remove.mock.mockImplementationOnce(async () => { throw new Error("private") })
  assert.match(await clear(), /Could not clear/)
  assert.match(await clear(), /cleared/)
  assert.equal(f.store.size, 0)
})

test("a broken cursor or duplicated scan key fails safely and the next report recovers", async t => {
  const { f, resolve, start, end, report } = await setup(t)
  await resolve()
  start("msg")
  end("msg")
  await setImmediate()
  const [[key, value]] = f.store
  const scan = f.ctx.storage.scan
  for (const page of [
    { entries: [{ key, value }, { key, value }] },
    { entries: [], next: key },
    { entries: [{ key: "session:one", value }] },
  ]) {
    f.ctx.storage.scan = async () => page
    assert.equal(await report(), "Cannot read local routing statistics.")
  }
  f.ctx.storage.scan = scan
  assert.match(await report(), /^Confirmed substitutions: 1 /)
})

test("clearing during an in-flight request prevents a late completion from repopulating history", async t => {
  const { resolve, start, end, report, clear } = await setup(t)
  await resolve()
  start("in-flight")
  await setImmediate()
  assert.match(await clear(), /cleared/)
  end("in-flight")
  assert.match(await report(), /Confirmed substitutions: 0 /)
})

test("clearing between tool steps keeps the preferred model for new steps in that execution", async t => {
  const { f, resolve, start, end, report, clear } = await setup(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } },
  })
  await f.prompt()
  await resolve()
  start("before", b)
  end("before", { finish: "tool-calls" })
  assert.match(await report(), /Confirmed substitutions: 1 /)
  assert.match(await clear(), /cleared/)
  assert.match(await report(), /Confirmed substitutions: 0 /)
  assert.deepEqual(await resolve(), b)
  start("after", b)
  end("after")
  assert.match(await report(), /deepseek\/pro#high -> zai\/glm#low: 0\/1 covered/)
})

test("manual reselection ends pin attribution without losing the already dispatched step", async t => {
  const { f, resolve, start, end, report } = await setup(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } },
  })
  await f.prompt()
  await resolve()
  start("tool", b)
  for (const model of [a, b]) await f.ctx.session.switchModel({ sessionID: "one", model })
  end("tool", { finish: "tool-calls" })
  await setImmediate()
  assert.match(await report(), /Confirmed substitutions: 1 /)
  await resolve()
  start("manual", b)
  end("manual")
  assert.match(await report(), /Confirmed substitutions: 1 /)
})

test("pausing preserves dispatched steps but stops attributing the held fallback", async t => {
  const { f, resolve, start, end, report } = await setup(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } },
  })
  await f.prompt()
  await resolve()
  start("in-flight", b)
  const request = { sessionID: "one", spec: "1h", selection: "zai/glm#low" }
  assert.match(await f.rpc.pause(request), /Routing paused/)
  end("in-flight", { finish: "tool-calls" })
  assert.match(await report(), /Confirmed substitutions: 1 /)
  assert.deepEqual(await resolve(), b)
  start("held", b)
  end("held")
  assert.match(await report(), /Confirmed substitutions: 1 /)
})

test("a pause between the provider switch and dispatch cancels attribution only if accepted", async t => {
  const { f, resolve, start, end, report } = await setup(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } },
  })
  for (const [selection, expected] of [["deepseek/pro", /Selection changed/], ["zai/glm#low", /Routing paused/]]) {
    await f.prompt()
    assert.match(await f.rpc.pause({ sessionID: "one", spec: "1h", selection }), expected)
    assert.deepEqual(await resolve(), b)
    start(selection, b)
    end(selection)
    assert.match(await report(), /Confirmed substitutions: 1 /)
  }
})

test("moving a session between locations ends attribution of its previous pin", async t => {
  const { f, emit, resolve, start, end, report } = await setup(t, {
    models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } },
  })
  await f.prompt()
  await resolve()
  start("tool", b)
  end("tool", { finish: "tool-calls" })
  emit("session.moved")
  assert.match(await report(), /Confirmed substitutions: 1 /)
  assert.deepEqual(await resolve(), b)
  start("later", b)
  end("later")
  assert.match(await report(), /Confirmed substitutions: 1 /)
})

test("a delayed duplicate start cannot claim a later substitution for the same model", async t => {
  const { resolve, start, end, report } = await setup(t)
  await resolve()
  start("past", local, { started: Date.now() - 1000 })
  end("past", { tokens: undefined })
  start("current", local, { started: Date.now() })
  end("current")
  const text = await report()
  assert.match(text, /Confirmed substitutions: 1 /)
  assert.match(text, /Estimated savings: USD 0\.001\b/)
})
