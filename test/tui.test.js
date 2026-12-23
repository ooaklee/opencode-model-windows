import assert from "node:assert/strict"
import test from "node:test"
import { statusRpc } from "../src/rpc.js"
import tui from "../src/tui.js"

function fixture(status = async () => "Preferred model: lab/primary") {
  const route = { type: "session", sessionID: "ses_one" }
  const calls = []
  const dialogs = []
  const warnings = []
  let command
  const dispose = tui.setup({
    client: {
      rpc(definition) {
        assert.equal(definition, statusRpc)
        return { status: (...args) => { calls.push(args); return status() } }
      },
    },
    keymap: {
      layer(factory) {
        const layer = factory()
        assert.equal(layer.mode, "global")
        command = layer.commands[0]
      },
    },
    data: { session: { get: id => ({ location: { directory: "/project/" + id } }) } },
    ui: {
      router: { current: () => route },
      dialog: { alert: async options => { dialogs.push(options) } },
      toast: { show: options => warnings.push(options.message) },
    },
  })
  return { route, command, calls, dialogs, warnings, dispose }
}

test("the status slash command and palette use the active session and its directory", async () => {
  const f = fixture()
  assert.deepEqual(f.command.slash, { name: "model-windows", arguments: true })
  assert.equal(f.command.palette, true)
  await f.command.run(" status ")
  f.route.sessionID = "ses_two"
  await f.command.run()
  assert.deepEqual(f.calls, [
    [{ sessionID: "ses_one" }, { location: { directory: "/project/ses_one" } }],
    [{ sessionID: "ses_two" }, { location: { directory: "/project/ses_two" } }],
  ])
  assert.deepEqual(f.dialogs.map(d => d.message), ["Preferred model: lab/primary", "Preferred model: lab/primary"])
})

test("unsupported arguments and the home screen never submit a request", async () => {
  const f = fixture()
  await f.command.run("status private-input")
  f.route.type = "home"
  await f.command.run("status")
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.dialogs, [])
  assert.equal(f.warnings.length, 2)
  assert.doesNotMatch(f.warnings.join(" "), /private-input/)
})

test("the status dialog hides server errors and ignores replies after switching tabs or unloading", async () => {
  const f = fixture(async () => { throw new Error("private-server-details") })
  await f.command.run("status")
  assert.match(f.dialogs[0].message, /unavailable/)
  assert.doesNotMatch(f.dialogs[0].message, /private-server-details/)

  const pending = fixture()
  const first = pending.command.run("status")
  pending.route.sessionID = "ses_two"
  await first
  const second = pending.command.run("status")
  pending.dispose()
  await second
  assert.deepEqual(pending.dialogs, [])
})
