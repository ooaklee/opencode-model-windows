import assert from "node:assert/strict"
import test from "node:test"
import { a, b, c, fixture } from "./session-fixture.js"

const input = { sessionID: "one" }
const expected = {
  selection: "deepseek/pro#high",
  preferred: "deepseek/pro#high",
  confirmed: "unknown",
  predicted: "zai/glm#low",
  nextChange: "2026-12-18T10:00:00.000Z",
  pauseUntil: "none",
}

async function panelFixture(t) {
  const f = await fixture(t)
  Object.assign(f.sessions.one, { id: "one", location: f.ctx.location })
  f.ctx.session.context = t.mock.fn(async () => [])
  const inference = t.mock.fn()
  Object.assign(f.ctx.session, { prompt: inference, generate: inference, synthetic: inference })
  t.after(() => {
    assert.equal(inference.mock.callCount(), 0)
    assert.deepEqual(f.switches, [])
  })
  return f
}

test("the panel reads one session and returns only display labels and UTC times", async t => {
  const f = await panelFixture(t)
  const reply = {
    type: "assistant", finish: "stop", model: c, time: { created: 1, completed: 2 },
    content: [{ type: "text", text: "private reply" }], credentialID: "private key",
  }
  f.ctx.session.context = t.mock.fn(async () => [
    { type: "user", text: "private question" }, reply,
    { ...reply, model: a, sessionID: "two" },
    { ...reply, model: b, error: { message: "private error" } },
  ])
  const catalogue = t.mock.method(f.ctx.model, "list")
  const save = t.mock.method(f.ctx.storage, "set")
  const remove = t.mock.method(f.ctx.storage, "remove")
  assert.deepEqual(await f.rpc.panel(input), { ...expected, confirmed: "other/model" })
  assert.deepEqual(f.ctx.session.context.mock.calls.map(call => call.arguments), [[input]])
  assert.equal(catalogue.mock.callCount(), 1)
  assert.equal(save.mock.callCount(), 0)
  assert.equal(remove.mock.callCount(), 0)
})

test("the panel follows the saved preference, active pause and exact expiry", async t => {
  const f = await panelFixture(t)
  f.sessions.one.model = b
  f.store.set("session:one", { selected: b, preferred: a })
  f.time("09:45")
  await f.rpc.pause({ ...input, spec: "30m", selection: "zai/glm#low" })
  assert.deepEqual(await f.rpc.panel(input), {
    ...expected, selection: "zai/glm#low", nextChange: "none", pauseUntil: "2026-12-18T10:15:00.000Z",
  })
  f.time("10:15")
  assert.deepEqual(await f.rpc.panel(input), {
    ...expected, selection: "zai/glm#low", predicted: "deepseek/pro#high", nextChange: "2026-12-25T06:00:00.000Z",
  })
})

test("unavailable context, catalogue and pin use the same safe defaults as status", async t => {
  const f = await panelFixture(t)
  const fail = async () => { throw new Error("private credentials") }
  f.ctx.session.context = fail
  f.ctx.model.list = fail
  assert.deepEqual(await f.rpc.panel(input), { ...expected, predicted: expected.selection })
  delete f.sessions.one.model
  assert.deepEqual(await f.rpc.panel(input), {
    selection: "unknown", preferred: "unknown", confirmed: "unknown", predicted: "unknown",
    nextChange: "none", pauseUntil: "none",
  })
})

test("missing, mismatched and foreign sessions reveal nothing and stop before context or storage", async t => {
  const f = await panelFixture(t)
  const storage = t.mock.method(f.ctx.storage, "get")
  assert.equal(await f.rpc.panel({}), null)
  assert.equal(await f.rpc.panel({ sessionID: "missing" }), null)
  for (const change of [
    { id: "two" },
    { location: { directory: "/other" } },
    { location: { ...f.ctx.location, workspaceID: "other" } },
  ]) {
    f.sessions.one = { id: "one", location: f.ctx.location, model: c, ...change }
    assert.equal(await f.rpc.panel(input), null)
    assert.equal(await f.rpc.status(input), "Session unavailable at this location.")
  }
  assert.equal(f.ctx.session.context.mock.callCount(), 0)
  assert.equal(storage.mock.callCount(), 0)
})

test("session and pause lookup failures return null without exposing error details", async t => {
  const f = await panelFixture(t)
  const fail = async () => { throw new Error("private details") }
  f.ctx.storage.get = fail
  assert.equal(await f.rpc.panel(input), null)
  assert.equal(await f.rpc.status(input), "Cannot read session status.")
  f.ctx.session.get = fail
  assert.equal(await f.rpc.panel(input), null)
  assert.equal(await f.rpc.status(input), "Cannot read session status.")
})

test("a panel cannot overwrite or remove another client's newer pause", async t => {
  const f = await panelFixture(t)
  const target = { ...input, selection: expected.selection }
  const pause = { ...target, spec: "30m", expectedPauseUntil: "none" }
  assert.match(await f.rpc.pause(pause), /Routing paused/)
  const first = await f.rpc.panel(input)
  const stale = { ...target, expectedPauseUntil: first.pauseUntil }

  // A text command extends the pause before the panel's resume is processed.
  const [extended, declined] = await Promise.all([
    f.rpc.pause({ ...target, spec: "2h" }), f.rpc.resume(stale),
  ])
  assert.match(extended, /Routing paused/)
  assert.match(declined, /Pause changed/)
  assert.match(await f.rpc.pause(pause), /Pause changed/)
  const next = await f.rpc.panel(input)
  assert.equal(next.pauseUntil, "2026-12-18T08:00:00.000Z")
  const resume = { ...target, expectedPauseUntil: next.pauseUntil }
  assert.match(await f.rpc.resume({ ...resume, selection: "other/model" }), /Selection changed/)
  assert.equal((await f.rpc.panel(input)).pauseUntil, next.pauseUntil)
  assert.match(await f.rpc.resume(resume), /Routing resumed/)
  assert.equal((await f.rpc.panel(input)).pauseUntil, "none")
})

for (const action of ["pause", "resume"]) {
  test("a model change during the pause lookup cancels panel " + action, async t => {
    const f = await panelFixture(t)
    const target = { ...input, selection: expected.selection }
    if (action === "resume") await f.rpc.pause({ ...target, spec: "30m" })
    const { pauseUntil } = await f.rpc.panel(input)
    const before = f.store.get("pause:one")
    f.ctx.storage.get = async key => {
      f.sessions.one.model = b
      return f.store.get(key)
    }
    const request = { ...target, expectedPauseUntil: pauseUntil }
    if (action === "pause") request.spec = "30m"
    assert.match(await f.rpc[action](request), /Selection changed/)
    assert.equal(f.store.get("pause:one"), before)
  })
}
