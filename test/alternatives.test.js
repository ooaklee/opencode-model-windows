import test from "node:test"
import assert from "node:assert/strict"
import { createRouter, parseRef } from "../src/router.js"
import { a, b as z, window, fixture as sessionFixture } from "./session-fixture.js"

const b = parseRef("deepseek/backup")
const blocked = { start: "00:00", end: "00:00" }

async function fixture(t, options = {}) {
  const f = await sessionFixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/gone", "deepseek/off", "deepseek/glm#turbo", "deepseek/backup"] },
  }, ...options })
  f.catalogue.push(
    { ...b, enabled: true, variants: [] },
    { providerID: "deepseek", id: "off", enabled: false, variants: [] },
    { providerID: "deepseek", id: "glm", enabled: true, variants: [{ id: "low" }] },
    { providerID: "zai", id: "backup", enabled: true, variants: [] },
  )
  return {
    ...f,
    list: t.mock.method(f.ctx.model, "list"),
    async resolve(ref, kind = "primary") {
      const event = { model: structuredClone(ref), kind, sessionID: "one" }
      await f.hooks.get("experimental.model.resolve")(event)
      return event.model
    },
  }
}

test("ordered fallbacks pick the first eligible candidate using a single snapshot", async t => {
  const f = await fixture(t)
  f.time("05:59:59")
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 0)
  f.time("06:00")
  assert.deepEqual(await f.resolve(a), b)
  assert.equal(f.list.mock.callCount(), 1)
  assert.equal(f.warnings.mock.callCount(), 0)
})

test("a candidate whose scheduled chain cannot reach an eligible target is skipped", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/dead", "deepseek/mid", "deepseek/glm#low"] },
    "deepseek/mid": { windows: [blocked], fallbacks: ["deepseek/off", "deepseek/backup"] },
    "deepseek/dead": { windows: [blocked], fallback: "deepseek/off" },
  } })
  assert.deepEqual(await f.resolve(a), b)
  assert.equal(f.warnings.mock.callCount(), 0)
  assert.equal(f.list.mock.callCount(), 1)
  f.catalogue.find(entry => entry.providerID === b.providerID && entry.id === b.id).enabled = false
  assert.deepEqual(await f.resolve(a), parseRef("deepseek/glm#low"))
  assert.equal(f.list.mock.callCount(), 2)
})

test("exhausted candidates warn exactly once and keep the current selection", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/gone", "deepseek/off", "deepseek/glm#turbo"] },
  } })
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.warnings.mock.callCount(), 1)
  assert.equal(f.list.mock.callCount(), 1)
  // Each subsequent decision warns once again, never in a retry loop.
  await f.resolve(a)
  assert.equal(f.warnings.mock.callCount(), 2)
  assert.equal(f.list.mock.callCount(), 2)
})

test("a catalogue read failure warns once and never replays the lookup", async t => {
  const f = await fixture(t)
  f.ctx.model.list = async () => { throw new Error("provider offline") }
  const list = t.mock.method(f.ctx.model, "list")
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(list.mock.callCount(), 1)
  assert.equal(f.warnings.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(f.warnings.mock.calls), /provider offline/)
})

test("cross-provider opt-in switches idle sessions and honours busy guards", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["zai/glm#low", "zai/backup"] },
  } })
  f.sessions.two.time = { busy: 42 }
  await Promise.all([f.prompt(), f.prompt("two")])
  assert.deepEqual(f.sessions.one.model, z)
  assert.deepEqual(f.sessions.two.model, a)
  f.sessions.two.time = { idle: 43 }
  await f.prompt("two")
  assert.deepEqual(f.sessions.two.model, z)
  f.time("10:00")
  await Promise.all([f.prompt(), f.prompt("two")])
  assert.deepEqual(f.sessions.one.model, a)
  assert.deepEqual(f.sessions.two.model, a)
  assert.equal(f.store.size, 0)
  assert.equal(f.warnings.mock.callCount(), 0)
})

test("a single fallback rule keeps working alongside ordered fallback rules", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/gone", "deepseek/backup"] },
    "zai/glm": { windows: [window], fallback: "zai/backup" },
  } })
  assert.deepEqual(await f.resolve(a), b)
  assert.deepEqual(await f.resolve(z, "compaction"), parseRef("zai/backup"))
  assert.equal(f.warnings.mock.callCount(), 0)
})

test("invalid alternatives are rejected even after a valid first choice", () => {
  const rule = (...fallbacks) => ({ windows: [blocked], fallbacks })
  const build = models => createRouter({ models })
  assert.throws(() => build({ "p/a": rule() }), /non-empty/)
  assert.throws(() => build({ "p/a": { ...rule("p/b"), fallback: "p/b" } }), /exactly one/)
  for (const fallbacks of [null, "p/b", ["p/b", null], ["p/b", "invalid"]]) {
    assert.throws(() => build({ "p/a": { windows: [blocked], fallbacks } }), /p\/a:/)
  }
  assert.throws(() => build({ "p/a": rule("p/b", "q/c") }), /crossProvider/)
  assert.throws(() => build({ "p/a": rule("p/b", "p/c"), "p/c": rule("p/a#low") }), /cycle/)
  assert.throws(() => build({
    "p/a": rule("p/b", "p/c"), "p/c": rule("p/d"), "p/d": rule("p/e"), "p/e": rule("p/f"),
  }), /three-hop/)
})

test("lateral alternatives do not consume hops in a three-hop named schedule", async t => {
  const rule = (...fallbacks) => ({ schedule: "peak", fallbacks })
  const f = await fixture(t, { schedules: { peak: { windows: [window] } }, models: {
    "deepseek/pro": rule("deepseek/gone", "deepseek/mid"),
    "deepseek/mid": rule("deepseek/off", "deepseek/next"),
    "deepseek/next": rule("deepseek/glm#bad", "deepseek/glm#low", "deepseek/backup"),
  } })
  assert.deepEqual(await f.resolve(a), parseRef("deepseek/glm#low"))
  assert.equal(f.list.mock.callCount(), 1)
})

const mixed = { models: {
  "deepseek/pro": { windows: [window], fallbacks: ["zai/glm#low", "deepseek/backup"] },
} }

test("a mixed list shares one snapshot with the matching request and refreshes on the next prompt", async t => {
  const f = await fixture(t, mixed)
  const first = f.catalogue.find(entry => entry.providerID === "zai" && entry.id === "glm")
  first.enabled = false
  await f.prompt()
  first.enabled = true
  assert.deepEqual(await f.resolve(a), b)
  assert.deepEqual(f.sessions.one.model, a)
  assert.equal(f.list.mock.callCount(), 1)
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, z)
  assert.equal(f.list.mock.callCount(), 2)
  first.enabled = false
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, a)
  assert.deepEqual(await f.resolve(a), b)
  assert.equal(f.list.mock.callCount(), 3)
  assert.equal(f.store.size, 0)
})

test("an unreadable mixed catalogue cannot trigger a second lookup or warning", async t => {
  const f = await fixture(t, mixed)
  f.list.mock.mockImplementationOnce(async () => { throw new Error("private") })
  await f.prompt()
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 1)
  assert.equal(f.warnings.mock.callCount(), 1)
})

test("auxiliary steps and unpinned sessions can only use local branches", async t => {
  const f = await fixture(t, { ...mixed, kinds: ["primary", "title", "compaction", "generate"] })
  f.sessions.one.model = undefined
  await f.prompt()
  for (const kind of ["primary", "title", "compaction", "generate"]) {
    assert.deepEqual(await f.resolve(a, kind), b)
  }
  assert.deepEqual(f.switches, [])
})

test("a rejected provider switch keeps the pin instead of trying another candidate", async t => {
  const f = await fixture(t, mixed)
  f.ctx.session.switchModel = async () => { throw new Error("rejected") }
  await f.prompt()
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 1)
  assert.equal(f.warnings.mock.callCount(), 1)
  assert.equal(f.store.size, 0)
})

test("an active pause prevents catalogue checks and every mixed-list choice", async t => {
  const f = await fixture(t, mixed)
  f.store.set("pause:one", Date.now() + 60_000)
  await f.prompt()
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 0)
  f.time("06:01")
  await f.prompt()
  assert.deepEqual(f.sessions.one.model, z)
})

test("a mixed-list decision does not outlive the schedule boundary", async t => {
  const f = await fixture(t, mixed)
  f.time("09:59:59")
  f.catalogue.find(entry => entry.id === "glm" && entry.providerID === "zai").enabled = false
  await f.prompt()
  f.time("10:00")
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 1)
})

test("a valid same-provider first choice wins before an available foreign model", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/glm#low", "zai/glm#low"] },
  } })
  await f.prompt()
  assert.deepEqual(await f.resolve(a), parseRef("deepseek/glm#low"))
  assert.deepEqual(f.sessions.one.model, a)
  assert.equal(f.list.mock.callCount(), 1)
  assert.deepEqual(f.switches, [])
})

test("a shared target retains both its local and cross-provider paths in order", async t => {
  const models = {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/backup", "zai/glm"] },
    "zai/glm": { windows: [blocked], fallback: "deepseek/backup" },
  }
  const f = await fixture(t, { models })
  const router = createRouter({ crossProvider: true, models })
  const paths = [...router.candidates(a, new Date())]
  assert.deepEqual(paths.map(route => route.crossesProvider), [false, true])
  await f.prompt()
  assert.deepEqual(await f.resolve(a), b)
  assert.deepEqual(f.switches, [])
  assert.equal(f.list.mock.callCount(), 1)
})

test("a nested choice can reach a different variant of the same model", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/glm#high", "deepseek/mid"] },
    "deepseek/mid": { windows: [blocked], fallback: "deepseek/glm#low" },
  } })
  assert.deepEqual(await f.resolve(a), parseRef("deepseek/glm#low"))
  assert.equal(f.list.mock.callCount(), 1)
})

test("busy sessions can use local alternatives without switching providers", async t => {
  const f = await fixture(t, mixed)
  f.sessions.one.time = { busy: 42 }
  await f.prompt()
  assert.deepEqual(await f.resolve(a), b)
  assert.deepEqual(f.switches, [])
})

test("a pause between the prompt and request suppresses the pending local fallback", async t => {
  const f = await fixture(t, mixed)
  f.catalogue.find(entry => entry.providerID === z.providerID && entry.id === z.id).enabled = false
  await f.prompt()
  assert.equal(f.list.mock.callCount(), 1)
  f.store.set("pause:one", Date.now() + 60_000)
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 1)
})

for (const interruption of ["minute tick", "queued prompt", "busy prompt"]) {
  test(`a ${interruption} preserves a failed catalogue decision for the active request`, async t => {
    const f = await fixture(t, mixed)
    f.time("06:20:59")
    f.list.mock.mockImplementationOnce(async () => { throw new Error("offline") })
    await f.prompt()
    if (interruption === "minute tick") f.time("06:21")
    else {
      f.sessions.one.time = { busy: 42 }
      await f.prompt("one", interruption === "queued prompt" ? "queue" : "steer")
    }
    assert.deepEqual(await f.resolve(a), a)
    assert.equal(f.list.mock.callCount(), 1)
    assert.equal(f.warnings.mock.callCount(), 1)
    // Only the matching primary request consumes the result.
    assert.deepEqual(await f.resolve(a), b)
    assert.equal(f.list.mock.callCount(), 2)
  })
}

test("the matching request uses the prompt snapshot across minutes and follows nested boundaries", async t => {
  const f = await fixture(t, { models: {
    "deepseek/pro": { windows: [window], fallbacks: ["deepseek/glm#low", "zai/glm#low"] },
    "deepseek/glm": { windows: [{ start: "07:00", end: "08:00" }], fallback: "deepseek/backup" },
  } })
  f.time("06:59:59")
  await f.prompt()
  f.catalogue.length = 0
  f.time("07:00")
  assert.deepEqual(await f.resolve(a), b)
  assert.equal(f.list.mock.callCount(), 1)
  assert.equal(f.warnings.mock.callCount(), 0)
})

test("an invalid pause cannot discard a pending routing decision", async t => {
  const f = await fixture(t, mixed)
  Object.assign(f.sessions.one, { id: "one", location: f.ctx.location })
  f.list.mock.mockImplementationOnce(async () => { throw new Error("offline") })
  await f.prompt()
  const reply = await f.rpc.pause({ sessionID: "one", selection: "deepseek/pro#high", spec: "until 05:30" })
  assert.match(reply, /Invalid pause/)
  assert.deepEqual(await f.resolve(a), a)
  assert.equal(f.list.mock.callCount(), 1)
  assert.equal(f.warnings.mock.callCount(), 1)
})

for (const alreadySwitched of [false, true]) {
  test(`a ${alreadySwitched ? "retained" : "new"} foreign pin shares its snapshot across a nested boundary`, async t => {
    const f = await fixture(t, { models: {
      ...mixed.models,
      "zai/glm": { windows: [{ start: "07:00", end: "08:00" }], fallback: "zai/backup" },
    } })
    if (alreadySwitched) {
      await f.prompt()
      assert.deepEqual(await f.resolve(z), z)
      f.list.mock.resetCalls()
    }
    f.time("06:59:59")
    await f.prompt()
    assert.deepEqual(f.sessions.one.model, z)
    f.catalogue.length = 0
    f.time("07:00")
    assert.deepEqual(await f.resolve(z), parseRef("zai/backup"))
    assert.equal(f.list.mock.callCount(), 1)
    assert.equal(f.warnings.mock.callCount(), 0)
  })
}
