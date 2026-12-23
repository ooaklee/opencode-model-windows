import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import test from "node:test"
import { createPlugin } from "../src/plugin.js"
import { label, parseRef } from "../src/router.js"

const primary = parseRef("lab/primary#high")
const backup = parseRef("lab/backup#low")
const other = parseRef("other/backup#low")
const location = { directory: "/project" }

async function fixture(t, fallback = backup, kinds) {
  let clock = "08:00"
  const hooks = new Map()
  const events = new EventEmitter()
  const store = new Map()
  const sessions = Object.fromEntries(["one", "two"].map(id => [id, { id, location, model: primary, time: {} }]))
  const inference = t.mock.fn()
  const select = (sessionID, model) => {
    const previous = sessions[sessionID].model
    sessions[sessionID].model = model
    events.emit("event", { type: "session.model.selected", data: { sessionID, previous, model } })
  }
  let rpc, dispose
  const ctx = {
    location,
    options: {
      kinds, crossProvider: fallback === other,
      models: { "lab/primary": { windows: [{ start: "06:00", end: "10:00" }], fallback: label(fallback) } },
    },
    rpc: { async register(_, handlers) {
      rpc = handlers
      return { dispose() { rpc = undefined } }
    } },
    session: {
      get: async ({ sessionID }) => structuredClone(sessions[sessionID]),
      context: async () => [],
      prompt: inference, generate: inference, synthetic: inference,
      async hook(name, fn) {
        hooks.set(name, fn)
        return { dispose: () => hooks.delete(name) }
      },
      switchModel: async ({ sessionID, model }) => select(sessionID, model),
    },
    storage: {
      get: async key => structuredClone(store.get(key)),
      set: async (key, value) => { store.set(key, structuredClone(value)) },
      remove: async key => store.delete(key),
    },
    event: {
      async *subscribe({ types, signal }) {
        for await (const [event] of on(events, "event", { signal })) {
          if (types.includes(event.type)) yield event
        }
      },
    },
    model: { list: async () => ({ data: [primary, fallback].map(model => ({
      ...model, enabled: true, variants: [{ id: model.variant }],
    })) }) },
  }
  async function restart() {
    await dispose?.()
    dispose = await createPlugin(() => new Date("2027-01-08T" + clock + "Z")).setup(ctx)
  }
  await restart()
  t.after(async () => {
    await dispose()
    assert.equal(inference.mock.callCount(), 0)
  })
  return {
    restart, sessions, select, hooks, events, storage: ctx.storage, session: ctx.session, catalogue: ctx.model,
    at: time => { clock = time },
    pause: (spec, selection = sessions.one.model ? label(sessions.one.model) : "unpinned") =>
      rpc.pause({ sessionID: "one", spec, selection }),
    resume: () => rpc.resume({ sessionID: "one" }),
    status: () => rpc.status({ sessionID: "one" }),
    prompt: (sessionID = "one", delivery = "steer") => hooks.get("prompt")({ sessionID, delivery }),
    async resolve(sessionID = "one", kind = "primary") {
      const event = { sessionID, kind, model: sessions[sessionID].model }
      await hooks.get("experimental.model.resolve")(event)
      return event.model
    },
  }
}

test("a pause survives a restart and expires at the original instant for this session only", async t => {
  const kinds = ["primary", "compaction", "title", "generate"]
  const f = await fixture(t, backup, kinds)
  const reply = await f.pause("30m")
  assert.match(reply, /2027-01-08T08:30:00/)
  for (const kind of kinds) {
    assert.deepEqual(await f.resolve("one", kind), primary)
    assert.deepEqual(await f.resolve("two", kind), backup)
  }
  f.at("08:15")
  await f.restart()
  const report = await f.status()
  assert.match(report, /2027-01-08T08:30:00/)
  assert.match(report, /^Predicted: lab\/primary#high$/m)
  f.at("08:29:59.999")
  assert.deepEqual(await f.resolve(), primary)
  f.at("08:30")
  assert.deepEqual(await f.resolve(), backup)
  assert.deepEqual(f.sessions.one.model, primary)
})

test("invalid durations and elapsed UTC clock times preserve the active pause", async t => {
  const f = await fixture(t)
  await f.pause("until 08:30")
  const report = await f.status()
  assert.match(report, /2027-01-08T08:30:00/)
  for (const spec of ["0m", "-5m", "1.5h", "9".repeat(20) + "h", "invalid", "until 24:00", "until 08:60", "until 07:59", "until 08:00"]) {
    const reply = await f.pause(spec)
    assert.match(reply, /invalid|future/i, spec)
    assert.equal(await f.status(), report, spec)
  }
  f.at("08:30")
  assert.deepEqual(await f.resolve(), backup)
})

test("durations can cross UTC midnight but clock times never roll over to tomorrow", async t => {
  const f = await fixture(t)
  f.at("23:00")
  assert.match(await f.pause("2h"), /2027-01-09T01:00:00.000Z/)
  assert.match(await f.pause("until 01:00"), /invalid/i)
  assert.match(await f.status(), /2027-01-09T01:00:00.000Z/)
})

test("early resume allows a provider switch only on the next eligible idle prompt", async t => {
  const f = await fixture(t, other)
  await f.pause("2h")
  await f.prompt()
  await f.prompt("two")
  assert.deepEqual(f.sessions.one.model, primary)
  assert.deepEqual(f.sessions.two.model, other)
  f.sessions.one.time = { busy: 1 }
  await f.resume()
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, primary)
  f.sessions.one.time.idle = 2
  await f.prompt("one", "queue")
  assert.deepEqual(f.sessions.one.model, primary)
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, other)
})

test("an active fallback stays selected across the window end until the pause expires", async t => {
  const f = await fixture(t, other)
  f.at("09:45")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, other)
  await f.pause("30m")
  f.at("10:00")
  await f.restart()
  await f.prompt()
  const report = await f.status()
  assert.match(report, /^Selection: other\/backup#low$/m)
  assert.match(report, /^Preferred: lab\/primary#high$/m)
  assert.match(report, /^Predicted: other\/backup#low$/m)
  assert.match(report, /2027-01-08T10:15:00/)
  f.at("10:15")
  assert.deepEqual(f.sessions.one.model, other)
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, primary)
})

test("manual reselection during a pause cancels stale restoration", async t => {
  const f = await fixture(t, other)
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, other)
  await f.pause("until 11:00")
  f.select("one", { ...other, variant: "manual" })
  f.select("one", other)
  f.at("10:00")
  await f.resume()
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, other)
})

test("pause and resume cannot modify a session belonging to another location", async t => {
  const f = await fixture(t)
  const foreign = { ...location, workspaceID: "another-workspace" }
  f.sessions.one.location = foreign
  await f.pause("30m")
  f.sessions.one.location = location
  assert.deepEqual(await f.resolve(), backup)
  await f.pause("30m")
  f.sessions.one.location = foreign
  await f.resume()
  f.sessions.one.location = location
  assert.deepEqual(await f.resolve(), primary)
})

test("resuming never opts a session into provider switches or disabled request kinds", async t => {
  for (const f of [await fixture(t), await fixture(t, other, ["compaction"])]) {
    await f.pause("30m")
    await f.resume()
    await f.restart()
    assert.equal(f.hooks.has("prompt"), false)
    assert.deepEqual(await f.resolve("one", "title"), primary)
  }
})

test("failed pause or resume writes do not report success or erase a previous expiry", async t => {
  const f = await fixture(t)
  await f.pause("30m")
  const original = await f.status()
  assert.match(original, /2027-01-08T08:30:00/)
  const fail = async () => { throw new Error("private storage failure") }
  t.mock.method(f.storage, "set", fail)
  t.mock.method(f.storage, "remove", fail)
  for (const reply of [await f.pause("2h"), await f.resume()]) {
    assert.match(reply, /cannot|failed|could not/i)
    assert.doesNotMatch(reply, /private storage failure/)
  }
  await f.restart()
  assert.equal(await f.status(), original)
})

test("unreadable pause storage preserves the selection without leaking storage details", async t => {
  const f = await fixture(t)
  const warnings = t.mock.method(console, "warn", () => {})
  t.mock.method(f.storage, "get", async () => { throw new Error("private storage failure") })
  assert.deepEqual(await f.resolve(), primary)
  assert.doesNotMatch(await f.status(), /private storage failure/)
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), /private storage failure/)
})

test("a session becoming busy or changing model during the final pause check prevents a switch", async t => {
  for (const change of [{ time: { busy: 1 } }, { model: backup }]) {
    const f = await fixture(t, other)
    const get = f.storage.get
    let reads = 0
    t.mock.method(f.storage, "get", async key => {
      // Simulate a live change without relying on selection events arriving first.
      if (key === "pause:one" && ++reads === 2) Object.assign(f.sessions.one, change)
      return get(key)
    })
    await f.prompt()
    assert.equal(reads, 2)
    assert.deepEqual(f.sessions.one.model, change.model ?? primary)
    assert.equal(await get("session:one"), undefined)
  }
})

test("a pause confirmed while saving the return route stops the pending switch", async t => {
  const f = await fixture(t, other)
  const saving = Promise.withResolvers()
  const release = Promise.withResolvers()
  const set = f.storage.set
  t.mock.method(f.storage, "set", async (key, value) => {
    if (key === "session:one") {
      saving.resolve()
      await release.promise
    }
    return set(key, value)
  })
  const switching = f.prompt()
  await saving.promise
  try {
    assert.match(await f.pause("30m"), /2027-01-08T08:30:00/)
  } finally {
    release.resolve()
  }
  await switching
  assert.deepEqual(f.sessions.one.model, primary)
  await f.resume()
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, other)
})

test("a pause during a same-provider lookup cancels the substitution", async t => {
  const f = await fixture(t)
  const list = f.catalogue.list
  t.mock.method(f.catalogue, "list", async () => {
    await f.pause("30m")
    return list()
  })
  assert.deepEqual(await f.resolve(), primary)
})

test("a pause during a cross-provider catalogue lookup leaves no pending restoration", async t => {
  const f = await fixture(t, other)
  const list = f.catalogue.list
  t.mock.method(f.catalogue, "list", async () => {
    assert.match(await f.pause("30m"), /08:30:00/)
    return list()
  })
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, primary)
  assert.equal(await f.storage.get("session:one"), undefined)
})

test("a pause rejects a stale confirmation after an already dispatched switch", async t => {
  const f = await fixture(t, other)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const switchModel = f.session.switchModel
  t.mock.method(f.session, "switchModel", async input => {
    started.resolve()
    await finish.promise
    return switchModel(input)
  })
  const switching = f.prompt()
  await started.promise
  const pause = f.pause("30m")
  finish.resolve()
  await switching
  assert.match(await pause, /selection changed/i)
  f.at("10:00")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, primary)
})

test("a stale confirmation cannot extend a pause after a manual change", async t => {
  const f = await fixture(t)
  f.sessions.one.model = undefined
  assert.match(await f.pause("30m"), /08:30:00/)
  f.sessions.one.model = primary
  assert.match(await f.pause("2h", "unpinned"), /selection changed/i)
  assert.match(await f.pause("2h", "lab/primary#low"), /selection changed/i)
  assert.match(await f.status(), /08:30:00/)
})

test("a late pause write cannot overwrite a subsequent resume", async t => {
  const f = await fixture(t)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const set = f.storage.set
  t.mock.method(f.storage, "set", async (...args) => {
    started.resolve()
    await finish.promise
    return set(...args)
  })
  const pause = f.pause("30m")
  await started.promise
  const resume = f.resume()
  await new Promise(resolve => setImmediate(resolve))
  finish.resolve()
  await Promise.all([pause, resume])
  assert.deepEqual(await f.resolve(), backup)
})

test("deleting a session during a switch drains the queued pause and clears both records", async t => {
  const f = await fixture(t, other)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  t.mock.method(f.session, "switchModel", async () => {
    started.resolve()
    await finish.promise
    throw new Error("Session deleted")
  })
  t.mock.method(console, "warn", () => {})
  const switching = f.prompt()
  await started.promise
  const pause = f.pause("30m")
  delete f.sessions.one
  f.events.emit("event", { type: "session.deleted", data: { sessionID: "one" } })
  finish.resolve()
  await switching
  assert.match(await pause, /session unavailable/i)
  await f.restart()
  assert.equal(await f.storage.get("session:one"), undefined)
  assert.equal(await f.storage.get("pause:one"), undefined)
})

test("deleting a session clears its pause even without cross-provider routing", async t => {
  const f = await fixture(t)
  await f.pause("30m")
  assert.deepEqual(await f.resolve(), primary)
  f.events.emit("event", { type: "session.deleted", data: { sessionID: "one" } })
  await new Promise(resolve => setImmediate(resolve))
  await f.restart()
  assert.deepEqual(await f.resolve(), backup)
})
