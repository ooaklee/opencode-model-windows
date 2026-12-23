import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { createPanel, panelTarget, panelView } from "../src/panel.js"

const at = "2027-01-08T08:32:05.000Z"
const boundary = "2027-01-08T10:00:00.000Z"
const selection = "lab/primary#high"

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(at) })
  const route = { type: "session", sessionID: "ses_a" }
  const location = { directory: "/project", workspaceID: "one" }
  const model = { providerID: "lab", id: "primary", variant: "high" }
  const get = () => ({ title: "private title", location, model, messages: ["private prompt"] })
  const ctx = {
    ui: { router: { current: () => route }, dialog: { clear: t.mock.fn(() => panel.dispose()) } },
    data: { session: { get } },
  }
  let pauseUntil = "none"
  const reply = (sessionID = route.sessionID) => ({
    selection, preferred: selection, confirmed: "unknown", predicted: "lab/" + sessionID,
    nextChange: boundary, pauseUntil,
  })
  const rpc = {
    panel: t.mock.fn(async ({ sessionID }) => reply(sessionID)),
    pause: t.mock.fn(async () => {
      pauseUntil = "2027-01-08T09:32:05.000Z"
      return "Routing paused until " + pauseUntil
    }),
    resume: t.mock.fn(async () => {
      pauseUntil = "none"
      return "Routing resumed."
    }),
  }
  let state
  const render = t.mock.fn(value => { state = value })
  const panel = createPanel(ctx, rpc, render)
  t.after(panel.dispose)
  const sync = () => panel.sync(panelTarget(ctx))
  const view = compact => panelView(state, compact)
  async function keys(...names) {
    for (const name of names) await panel.press(name)
  }
  return { ctx, route, location, model, rpc, reply, render, panel, sync, view, keys }
}

test("opening and refreshing read only the active route and never render private session data", async t => {
  const f = fixture(t)
  await f.sync()
  assert.deepEqual(f.view().lines, [
    "Session: ses_a", "Preferred: lab/primary#high", "Last confirmed: unknown", "Predicted: lab/ses_a",
    "Next change: 2027-01-08 10:00:00 UTC",
  ])
  assert.deepEqual(f.view(true).rows, ["> Pause for 30m  ← → duration", "  Refresh", "  Close"])
  assert.doesNotMatch(JSON.stringify(f.render.mock.calls), /private/)
  await f.keys("down", "return")
  assert.equal(f.rpc.panel.mock.callCount(), 2)
  for (const call of f.rpc.panel.mock.calls) {
    assert.deepEqual(call.arguments, [{ sessionID: "ses_a" }, { location: f.location }])
  }
  assert.equal(f.rpc.pause.mock.callCount() + f.rpc.resume.mock.callCount(), 0)
})

test("duration keys wrap and both confirmations default to Cancel", async t => {
  const f = fixture(t)
  await f.sync()
  for (const duration of ["15m", "2h", "1h"]) {
    await f.keys("left")
    assert.ok(f.view().rows[0].includes(duration))
  }
  await f.keys("return")
  assert.deepEqual(f.view(true).lines, ["Session: ses_a", "Selection: lab/primary#high", "Pause for 1h?"])
  assert.deepEqual(f.view(true).rows, ["Peak rates may apply.", "> Cancel", "  Pause for 1h"])
  await f.keys("return")
  assert.equal(f.rpc.pause.mock.callCount(), 0)
  await f.keys("return", "tab", "return")
  assert.deepEqual(f.rpc.pause.mock.calls[0].arguments, [
    { sessionID: "ses_a", spec: "1h", selection, expectedPauseUntil: "none" }, { location: f.location },
  ])
  assert.ok(f.view().lines.includes("Paused until: 2027-01-08 09:32:05 UTC"))
  assert.equal(f.view().rows[0], "> Resume routing")
  await f.keys("return", "return")
  assert.equal(f.rpc.resume.mock.callCount(), 0)
  await f.keys("return", "down", "return")
  assert.deepEqual(f.rpc.resume.mock.calls[0].arguments, [
    { sessionID: "ses_a", selection, expectedPauseUntil: "2027-01-08T09:32:05.000Z" }, { location: f.location },
  ])
  assert.match(f.view().rows[0], /> Pause for/)
})

test("Close dismisses the host dialog and cancels scheduled reads and pending keys", async t => {
  const f = fixture(t)
  await f.sync()
  await f.keys("shift+tab", "return", "return", "down", "return")
  t.mock.timers.tick(7200000)
  assert.equal(f.ctx.ui.dialog.clear.mock.callCount(), 1)
  assert.equal(f.rpc.panel.mock.callCount(), 1)
  assert.equal(f.rpc.pause.mock.callCount(), 0)
})

for (const field of ["session", "directory", "workspace", "variant", "home", "dispose"]) {
  test("confirmation cannot apply after a change of " + field, async t => {
    const f = fixture(t)
    await f.sync()
    await f.keys("return", "down")
    if (field === "session") f.route.sessionID = "ses_b"
    if (field === "directory") f.location.directory = "/other"
    if (field === "workspace") f.location.workspaceID = "two"
    if (field === "variant") f.model.variant = "low"
    if (field === "home") f.route.type = "home"
    if (field === "dispose") f.panel.dispose()
    await f.keys("return")
    assert.equal(f.rpc.pause.mock.callCount(), 0)
    if (field === "session") assert.ok(f.view().lines.includes("Predicted: lab/ses_b"))
    if (field === "variant") assert.match(f.view().lines.join(" "), /Selection changed/)
    if (field === "home") assert.deepEqual(f.view().rows, [])
  })
}

test("switching sessions updates the panel and rejects stale replies even after switching back", async t => {
  const f = fixture(t)
  const old = Promise.withResolvers()
  f.rpc.panel.mock.mockImplementationOnce(() => old.promise)
  const pending = f.sync()
  f.route.sessionID = "ses_b"
  await f.sync()
  assert.ok(f.view().lines.includes("Predicted: lab/ses_b"))
  f.route.sessionID = "ses_a"
  await f.sync()
  old.resolve(f.reply("old"))
  await pending
  assert.ok(f.view().lines.includes("Predicted: lab/ses_a"))
  assert.equal(f.rpc.panel.mock.callCount(), 3)
})

test("a slow mutation is sent once to the original session and its reply cannot replace a new view", async t => {
  const f = fixture(t)
  const old = Promise.withResolvers()
  f.rpc.pause.mock.mockImplementationOnce(() => old.promise)
  await f.sync()
  await f.keys("return", "down")
  const pending = f.panel.press("return")
  await f.keys("return", "down", "return")
  f.route.sessionID = "ses_b"
  await f.sync()
  old.resolve("private failure")
  await pending
  assert.equal(f.rpc.pause.mock.callCount(), 1)
  assert.equal(f.rpc.pause.mock.calls[0].arguments[0].sessionID, "ses_a")
  assert.ok(f.view().lines.includes("Predicted: lab/ses_b"))
  assert.equal(f.rpc.panel.mock.callCount(), 2)
})

test("a scheduled boundary refreshes the panel and cancels an open confirmation", async t => {
  const f = fixture(t)
  await f.sync()
  await f.keys("return", "down")
  f.rpc.panel.mock.mockImplementationOnce(async () => ({ ...f.reply(), nextChange: "none" }))
  t.mock.timers.tick(Date.parse(boundary) - Date.parse(at))
  await setImmediate()
  assert.equal(f.rpc.panel.mock.callCount(), 2)
  assert.match(f.view().rows[0], /^> Pause/)
  assert.equal(f.rpc.pause.mock.callCount(), 0)
})

test("read and mutation failures stay private, can be refreshed and never retry writes", async t => {
  const f = fixture(t)
  const fail = async () => { throw new Error("private details") }
  f.rpc.panel.mock.mockImplementationOnce(fail)
  await f.sync()
  assert.deepEqual(f.view().rows, ["> Refresh", "  Close"])
  assert.doesNotMatch(JSON.stringify(f.view()), /private/)
  await f.keys("return")
  f.rpc.pause.mock.mockImplementationOnce(fail)
  await f.keys("return", "right", "return")
  assert.match(f.view().lines.join(" "), /unconfirmed/)
  assert.doesNotMatch(JSON.stringify(f.view()), /private/)
  assert.equal(f.rpc.pause.mock.callCount(), 1)
})

test("pause expiry restores the schedule without a prompt or an explicit resume", async t => {
  const f = fixture(t)
  f.rpc.panel.mock.mockImplementationOnce(async () => ({
    ...f.reply(), pauseUntil: "2027-01-08T08:33:05.000Z", nextChange: "none",
  }))
  await f.sync()
  assert.equal(f.view().rows[0], "> Resume routing")
  t.mock.timers.tick(60_000)
  await setImmediate()
  assert.equal(f.rpc.panel.mock.callCount(), 2)
  assert.equal(f.rpc.resume.mock.callCount(), 0)
  assert.match(f.view().rows[0], /> Pause for/)
  assert.ok(f.view().lines.includes("Next change: 2027-01-08 10:00:00 UTC"))
})

test("a resume confirmation is discarded on switching workspace even with the same session ID", async t => {
  const f = fixture(t)
  f.rpc.panel.mock.mockImplementationOnce(async () => ({
    ...f.reply(), pauseUntil: "2027-01-08T08:33:05.000Z", nextChange: "none",
  }))
  await f.sync()
  await f.keys("return", "down")
  f.location.workspaceID = "two"
  await f.sync()
  assert.equal(f.rpc.panel.mock.calls[1].arguments[1].location.workspaceID, "two")
  await f.keys("return")
  assert.equal(f.rpc.resume.mock.callCount(), 0)
  assert.equal(f.rpc.pause.mock.callCount(), 0)
})

for (const field of ["pauseUntil", "nextChange"]) {
  test("a " + field + " crossed during a read triggers a fresh prediction", async t => {
    const f = fixture(t)
    const delayed = Promise.withResolvers()
    f.rpc.panel.mock.mockImplementationOnce(() => delayed.promise)
    const pending = f.sync()
    t.mock.timers.tick(1000)
    delayed.resolve({ ...f.reply("stale"), [field]: "2027-01-08T08:32:05.500Z" })
    await pending
    assert.equal(f.rpc.panel.mock.callCount(), 2)
    assert.ok(f.view().lines.includes("Predicted: lab/ses_a"))
    assert.match(f.view().rows[0], /> Pause for/)
  })
}

test("repeated expired replies stop after one retry and offer manual refresh", async t => {
  const f = fixture(t)
  f.rpc.panel.mock.mockImplementation(async () => ({ ...f.reply(), pauseUntil: at }))
  await f.sync()
  assert.equal(f.rpc.panel.mock.callCount(), 2)
  assert.deepEqual(f.view().rows, ["> Refresh", "  Close"])
  assert.match(f.view().lines.join(" "), /unavailable/)
})
