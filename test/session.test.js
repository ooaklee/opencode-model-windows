import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import { setImmediate } from "node:timers/promises"
import plugin from "../src/index.js"
import { parseRef } from "../src/router.js"

const a = parseRef("deepseek/pro#high")
const b = parseRef("zai/glm#low")
const c = parseRef("other/model")
const window = { days: ["fri"], start: "06:00", end: "10:00" }

async function fixture(t, options = {}) {
  const at = time => Date.parse("2026-12-18T" + time + "Z")
  t.mock.timers.enable({ apis: ["Date"], now: at("06:00") })
  const warnings = t.mock.method(console, "warn", () => {})
  const events = new EventEmitter()
  const hooks = new Map()
  const store = new Map()
  const switches = []
  const sessions = { one: { model: a, time: {} }, two: { model: a, time: {} } }
  const catalogue = [a, b, c].map(({ providerID, id, variant }) => ({
    providerID, id, enabled: true, variants: variant ? [{ id: variant }] : [],
  }))
  const ctx = {
    options: { crossProvider: true, models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } }, ...options },
    event: {
      async *subscribe({ signal, types }) {
        for await (const [event] of on(events, "event", { signal })) {
          if (types.includes(event.type)) yield event
        }
      },
    },
    storage: {
      get: async key => structuredClone(store.get(key)),
      set: async (key, value) => {
        // OpenCode 2.2.7 backs plugin storage with a NOT NULL column.
        if (value === null) throw new Error("Null storage value")
        store.set(key, structuredClone(value))
      },
      remove: async key => store.delete(key),
    },
    session: {
      async hook(name, fn) {
        assert.ok(!hooks.has(name))
        hooks.set(name, fn)
        return { dispose: async () => hooks.delete(name) }
      },
      get: async ({ sessionID }) => structuredClone(sessions[sessionID]),
      async switchModel({ sessionID, model }) {
        switches.push({ sessionID, model })
        const previous = sessions[sessionID].model
        sessions[sessionID].model = model
        events.emit("event", { type: "session.model.selected", data: { sessionID, previous, model } })
      },
    },
    model: { list: async () => ({ data: catalogue }) },
  }
  let dispose = await plugin.setup(ctx)
  t.after(async () => {
    await dispose()
    assert.equal(hooks.size, 0)
    assert.equal(events.listenerCount("event"), 0)
  })
  return {
    ctx, hooks, store, sessions, switches, warnings, catalogue, events,
    time: time => t.mock.timers.setTime(at(time)),
    prompt: (sessionID = "one", delivery = "steer") => hooks.get("prompt")({ sessionID, delivery }),
    async restart() {
      await dispose()
      assert.equal(hooks.size, 0)
      dispose = await plugin.setup(ctx)
    },
  }
}

test("switches on the first eligible prompt and restores the original variant after restart", async t => {
  const f = await fixture(t)
  f.time("05:59:59")
  await f.prompt()
  assert.deepEqual(f.switches, [])
  f.time("06:00")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  await f.restart()
  f.time("09:59:59")
  await f.prompt()
  f.time("10:00")
  await f.prompt()
  assert.deepEqual(f.switches, [{ sessionID: "one", model: b }, { sessionID: "one", model: a }])
  assert.equal(f.store.size, 0)
  assert.equal(f.warnings.mock.callCount(), 0)
})

test("the fallback uses its own default and an explicit default needs no named variant", async t => {
  const f = await fixture(t, { models: { "deepseek/pro": { windows: [window], fallback: "zai/glm" } } })
  f.sessions.one.model = parseRef("deepseek/pro#default")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, parseRef("zai/glm"))
  f.sessions.one.model.variant = "default"
  f.time("10:00")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, parseRef("deepseek/pro#default"))
})

test("a manual model, variant or unpin cancels restoration even if the fallback is later reselected", async t => {
  const f = await fixture(t)
  for (const manual of [c, parseRef("zai/glm#high"), undefined]) {
    f.sessions.one.model = a
    f.time("06:00")
    await f.prompt()
    f.sessions.one.model = manual
    await f.prompt()
    assert.deepEqual(f.sessions.one.model, manual)
    assert.equal(f.store.size, 0)
    f.sessions.one.model = b
    f.time("10:00")
    await f.prompt()
    assert.deepEqual(f.sessions.one.model, b)
  }
})

test("overlapping prompts share a decision per session and never claim an unrelated selection", async t => {
  const f = await fixture(t)
  f.sessions.two.model = b
  await Promise.all([f.prompt(), f.prompt("two"), f.prompt()])
  assert.deepEqual(f.switches, [{ sessionID: "one", model: b }])
  f.time("10:00")
  await Promise.all([f.prompt("two"), f.prompt()])
  assert.deepEqual(f.sessions.two.model, b)
  assert.deepEqual(f.sessions.one.model, a)
  f.sessions.two.model = undefined
  f.time("06:00")
  await f.prompt("two")
  assert.equal(f.sessions.two.model, undefined)
})

test("busy and queued prompts cannot switch or restore until the next idle prompt", async t => {
  const f = await fixture(t)
  for (const time of [{ busy: 42 }, { busy: 42, idle: 41 }, { busy: 42, idle: 42 }]) {
    f.sessions.one.time = time
    await f.prompt()
  }
  f.sessions.one.time.idle = 43
  await f.prompt("one", "queue")
  assert.deepEqual(f.switches, [])
  await f.prompt()
  f.time("10:00")
  f.sessions.one.time.busy = 44
  await f.prompt()
  f.sessions.one.time.idle = 45
  await f.prompt("one", "queue")
  assert.deepEqual(f.sessions.one.model, b)
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, a)
})

test("an excluded date restores the preferred variant on the first eligible prompt after local midnight", async t => {
  const rule = {
    timezone: "Asia/Shanghai",
    windows: [{ days: ["fri"], start: "22:00", end: "04:00" }],
    excludeDates: ["2026-12-19"],
    fallback: "zai/glm#low",
  }
  const f = await fixture(t, { models: { "deepseek/pro": rule } })
  f.time("15:59:59")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  f.time("16:00") // Saturday midnight in Shanghai, still Friday in UTC.
  await f.prompt("one", "queue")
  assert.deepEqual(f.sessions.one.model, b)
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, a)
  assert.equal(f.store.size, 0)
})

test("rechecks activity and the live selection after a slow catalogue lookup", async t => {
  const f = await fixture(t)
  f.ctx.model.list = async () => {
    f.sessions.one.time.busy = 1
    return { data: f.catalogue }
  }
  await f.prompt()
  f.sessions.one.time.idle = 2
  f.ctx.model.list = async () => {
    f.sessions.one.model = c
    return { data: f.catalogue }
  }
  await f.prompt()
  assert.deepEqual(f.switches, [])
  assert.equal(f.store.size, 0)
})

test("manual reselection during a catalogue lookup cancels an in-flight restoration", async t => {
  const f = await fixture(t)
  await f.prompt()
  f.time("10:00")
  const list = f.ctx.model.list
  f.ctx.model.list = async () => {
    await f.ctx.session.switchModel({ sessionID: "one", model: c })
    await f.ctx.session.switchModel({ sessionID: "one", model: b })
    await setImmediate()
    return list()
  }
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  f.ctx.model.list = list
  await f.prompt()
  assert.deepEqual(f.switches.map(({ model }) => model), [b, c, b])
  assert.equal(f.store.size, 0)
})

test("reconciles a failed prompt against the live selection before restoring", async t => {
  const f = await fixture(t)
  await Promise.all([f.prompt(), f.prompt("two")])
  // The hook has already run when admission or authentication fails.
  f.sessions.one.outcome = "failed"
  f.sessions.two.outcome = "failed"
  f.sessions.two.model = c
  f.time("10:00")
  await Promise.all([f.prompt(), f.prompt("two")])
  assert.deepEqual(f.sessions.one.model, a)
  assert.deepEqual(f.sessions.two.model, c)
  assert.equal(f.store.size, 0)
})

test("an unavailable target or catalogue warns and keeps the selection, including on restoration", async t => {
  const f = await fixture(t)
  const list = f.ctx.model.list
  const missing = async () => { throw new Error("offline") }
  for (const read of [missing, async () => ({ data: [] }), async () => ({ data: [{ ...b, enabled: false }] }),
    async () => ({ data: [{ ...b, variants: [] }] })]) {
    f.ctx.model.list = read
    await f.prompt()
  }
  assert.equal(f.warnings.mock.callCount(), 4)
  assert.deepEqual(f.switches, [])
  f.ctx.model.list = list
  await f.prompt()
  f.time("10:00")
  f.ctx.model.list = missing
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  assert.equal(f.store.size, 1)
  f.ctx.model.list = list
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, a)
})

for (const cleanup of ["succeeds", "fails"]) {
  test(`a rejected switch never claims a manual fallback when record deletion ${cleanup}`, async t => {
    const f = await fixture(t)
    const fail = async () => { throw new Error("private details") }
    const reject = t.mock.method(f.ctx.session, "switchModel", fail)
    const remove = cleanup === "fails" && t.mock.method(f.ctx.storage, "remove", fail)
    await f.prompt()
    assert.deepEqual(f.sessions.one.model, a)
    assert.equal(f.warnings.mock.callCount(), 1)
    assert.doesNotMatch(JSON.stringify(f.warnings.mock.calls), /private details/)
    reject.mock.restore()
    if (remove) remove.mock.restore()
    await f.ctx.session.switchModel({ sessionID: "one", model: b })
    await f.restart()
    f.time("10:00")
    await f.prompt()
    assert.deepEqual(f.switches.map(({ model }) => model), [b])
    assert.deepEqual(f.sessions.one.model, b)
  })
}

test("a rejected restore can be retried", async t => {
  const f = await fixture(t)
  const switchModel = f.ctx.session.switchModel
  await f.prompt()
  f.time("10:00")
  f.ctx.session.switchModel = async () => { throw new Error("private details") }
  await f.prompt()
  assert.equal(f.store.size, 1)
  assert.equal(f.warnings.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(f.warnings.mock.calls), /private details/)
  f.ctx.session.switchModel = switchModel
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, a)
})

test("request hooks never change provider, including tool steps, and primary can be disabled", async t => {
  const f = await fixture(t, { kinds: ["compaction", "title", "generate"] })
  assert.equal(f.hooks.has("prompt"), false)
  for (const kind of ["primary", "compaction", "title", "generate"]) {
    const event = { kind, model: a }
    await f.hooks.get("experimental.model.resolve")(event)
    assert.deepEqual(event.model, a)
  }
  assert.deepEqual(f.switches, [])
})

test("a manual switch away and back between prompts cancels ownership, and deletion clears storage", async t => {
  const f = await fixture(t)
  await f.prompt()
  await f.prompt("two")
  await f.ctx.session.switchModel({ sessionID: "one", model: c })
  await f.ctx.session.switchModel({ sessionID: "one", model: b })
  f.events.emit("event", { type: "session.deleted", data: { sessionID: "two" } })
  f.time("10:00")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  assert.equal(f.store.size, 0)
})

test("the primary resolve hook cannot switch providers during an active tool loop", async t => {
  const f = await fixture(t)
  const event = { kind: "primary", model: a }
  await f.hooks.get("experimental.model.resolve")(event)
  assert.deepEqual(event.model, a)
  assert.equal(f.switches.length, 0)
})

const chain = { models: {
  "deepseek/pro": { windows: [window], fallback: "zai/glm#low" },
  "zai/glm": { windows: [{ start: "07:00", end: "08:00" }], fallback: "other/model" },
} }

test("a changing fallback chain keeps the original preference across provider changes", async t => {
  const f = await fixture(t, chain)
  await f.prompt()
  f.time("07:00")
  await f.prompt()
  await f.restart()
  f.time("08:00")
  await f.prompt()
  f.time("10:00")
  await f.prompt()
  assert.deepEqual(f.switches.map(({ model }) => model), [b, c, b, a])
  assert.equal(f.store.size, 0)
})

for (const failure of ["write", "switch"]) {
  test(`a failed ${failure} between fallbacks preserves the original pin across restart`, async t => {
    const f = await fixture(t, chain)
    await f.prompt()
    f.time("07:00")
    const fail = async () => { throw new Error("unavailable") }
    const fault = failure === "write"
      ? t.mock.method(f.ctx.storage, "set", fail)
      : t.mock.method(f.ctx.session, "switchModel", fail)
    await f.prompt()
    fault.mock.restore()
    assert.deepEqual(f.sessions.one.model, b)
    await f.restart()
    f.time("10:00")
    await f.prompt()
    assert.deepEqual(f.switches.map(({ model }) => model), [b, a])
  })
}

test("a failed chain rollback does not claim the rejected target after a manual switch", async t => {
  const f = await fixture(t, chain)
  await f.prompt()
  f.time("07:00")
  const fail = async () => { throw new Error("private details") }
  const reject = t.mock.method(f.ctx.session, "switchModel", async () => {
    f.ctx.storage.set = fail
    throw new Error("private details")
  })
  const { set } = f.ctx.storage
  await f.prompt()
  reject.mock.restore()
  f.ctx.storage.set = set
  assert.deepEqual(f.sessions.one.model, b)
  assert.doesNotMatch(JSON.stringify(f.warnings.mock.calls), /private details/)
  await f.ctx.session.switchModel({ sessionID: "one", model: c })
  await f.restart()
  f.time("10:00")
  await f.prompt()
  assert.deepEqual(f.switches.map(({ model }) => model), [b, c])
})

for (const method of ["get", "set"]) {
  test(`storage.${method} failure leaves the original pin intact and warns without leaking details`, async t => {
    const f = await fixture(t)
    const fault = t.mock.method(f.ctx.storage, method, async () => { throw new Error("private details") })
    await f.prompt()
    fault.mock.restore()
    assert.deepEqual(f.sessions.one.model, a)
    assert.ok(f.warnings.mock.callCount() > 0)
    assert.doesNotMatch(f.warnings.mock.calls.flatMap(call => call.arguments).join(" "), /private details/)
    await f.restart()
    f.time("10:00")
    await f.prompt()
    assert.deepEqual(f.switches, [])
    assert.deepEqual(f.sessions.one.model, a)
    assert.equal(f.store.size, 0)
  })
}

test("a manual selection during a slow storage write cancels the pending switch", async t => {
  const f = await fixture(t)
  const { set } = f.ctx.storage
  f.ctx.storage.set = async (...args) => {
    await f.ctx.session.switchModel({ sessionID: "one", model: c })
    await setImmediate()
    return set(...args)
  }
  await f.prompt()
  f.ctx.storage.set = set
  assert.deepEqual(f.switches.map(({ model }) => model), [c])
  assert.equal(f.store.size, 0)
})

test("restoration waits for both the pinned model and its same-provider fallback", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallback: "deepseek/lite" },
    "deepseek/lite": { windows: [{ start: "06:00", end: "08:00" }], fallback: "zai/glm#low" },
  } })
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  f.time("08:00")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  assert.equal(f.store.size, 1)
  assert.equal(f.warnings.mock.callCount(), 1)

  const lite = parseRef("deepseek/lite")
  f.catalogue.push({ ...lite, enabled: true, variants: [] })
  f.catalogue[0].enabled = false
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, b)
  f.catalogue[0].enabled = true
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, a)
  assert.equal(f.store.size, 0)
  const event = { kind: "primary", model: f.sessions.one.model }
  await f.hooks.get("experimental.model.resolve")(event)
  assert.deepEqual(event.model, lite)
})
