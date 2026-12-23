import assert from "node:assert/strict"
import test from "node:test"
import { statusRpc } from "../src/rpc.js"
import tui from "../src/tui.js"

function fixture(reply = async () => "Preferred model: lab/primary", confirm = async () => true) {
  const route = { type: "session", sessionID: "ses_one" }
  const calls = []
  const dialogs = []
  const confirmations = []
  const model = { providerID: "other", id: "backup", variant: "low" }
  const warnings = []
  let command
  const dispose = tui.setup({
    client: {
      rpc(definition) {
        assert.equal(definition, statusRpc)
        const call = name => (...args) => {
          calls.push([name, ...args])
          return reply()
        }
        return Object.fromEntries(Object.keys(definition.methods).map(name => [name, call(name)]))
      },
    },
    keymap: {
      layer(factory) {
        const layer = factory()
        assert.equal(layer.mode, "global")
        command = layer.commands[0]
      },
    },
    data: { session: { get: id => ({ model, location: { directory: "/project/" + id, workspaceID: route.workspaceID } }) } },
    ui: {
      router: { current: () => route },
      dialog: {
        alert: async options => { dialogs.push(options) },
        confirm: async options => { confirmations.push(options); return confirm() },
      },
      toast: { show: options => warnings.push(options.message) },
    },
  })
  return { route, command, calls, dialogs, warnings, confirmations, model, dispose }
}

test("the status slash command and palette use the active session and its directory", async () => {
  const f = fixture()
  assert.deepEqual(f.command.slash, { name: "model-windows", arguments: true })
  assert.equal(f.command.palette, true)
  await f.command.run(" status ")
  f.route.sessionID = "ses_two"
  await f.command.run()
  assert.deepEqual(f.calls, [
    ["status", { sessionID: "ses_one" }, { location: { directory: "/project/ses_one" } }],
    ["status", { sessionID: "ses_two" }, { location: { directory: "/project/ses_two" } }],
  ])
  assert.deepEqual(f.dialogs.map(d => d.message), ["Preferred model: lab/primary", "Preferred model: lab/primary"])
})

test("unsupported arguments and the home screen never submit a request", async () => {
  const f = fixture()
  await f.command.run("status private-input")
  f.route.type = "home"
  await f.command.run("status")
  await f.command.run("stats")
  await f.command.run("stats clear")
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.confirmations, [])
  assert.deepEqual(f.dialogs, [])
  assert.equal(f.warnings.length, 4)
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

test("pause warns about peak rates and shows the active fallback before contacting the server", async () => {
  for (const spec of ["30m", "2h", "until 10:00"]) {
    const f = fixture(async () => "Paused until 2027-01-08T10:00:00.000Z")
    const pending = f.command.run("pause " + spec)
    assert.deepEqual(f.calls, [])
    const [prompt] = f.confirmations
    assert.match(prompt.message, /peak rates/i)
    assert.match(prompt.message, /other\/backup#low/)
    assert.ok(prompt.title.includes(spec))
    if (spec.startsWith("until")) assert.match(prompt.title, /UTC/)
    await pending
    assert.deepEqual(f.calls, [
      ["pause", { sessionID: "ses_one", spec, selection: "other/backup#low" }, { location: { directory: "/project/ses_one" } }],
    ])
    assert.match(f.dialogs[0].message, /2027-01-08T10:00:00.000Z/)
  }
})

test("resume uses only the active session and never prompts for a new pause", async () => {
  const f = fixture(async () => "Routing resumed.")
  f.route.sessionID = "ses_two"
  await f.command.run(" resume ")
  assert.deepEqual(f.confirmations, [])
  assert.deepEqual(f.calls, [
    ["resume", { sessionID: "ses_two" }, { location: { directory: "/project/ses_two" } }],
  ])
  assert.equal(f.dialogs[0].message, "Routing resumed.")
})

test("cancelling, dismissing or leaving the session while confirming never pauses it", async () => {
  for (const answer of [false, undefined]) {
    const f = fixture(undefined, async () => answer)
    await f.command.run("pause 30m")
    assert.equal(f.confirmations.length, 1)
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.dialogs, [])
  }

  for (const leave of [f => { f.route.sessionID = "ses_two" }, f => f.dispose()]) {
    const f = fixture()
    const pending = f.command.run("pause 30m")
    leave(f)
    await pending
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.dialogs, [])
  }
})

test("a confirmation for an earlier selection cannot pause the replacement model", async () => {
  const f = fixture()
  const pending = f.command.run("pause 30m")
  f.model.variant = "high"
  await pending
  assert.deepEqual(f.calls, [])
  assert.match(f.warnings[0], /selection changed/i)
})

test("invalid commands never display or forward arbitrary input", async () => {
  const f = fixture()
  const invalid = [
    "pause", "pause 0m", "pause -1h", "pause until 24:00", "pause 1h private-input", "resume private-input",
    "stats 1d", "stats private-input", "stats all private-input", "stats clear private-input", "clearStats",
  ]
  for (const command of invalid) await f.command.run(command)
  assert.equal(f.warnings.length, invalid.length)
  assert.doesNotMatch(f.warnings.join(" "), /private-input/)
  assert.deepEqual(f.confirmations, [])
  assert.deepEqual(f.calls, [])
})

test("an unconfirmed mutation does not leak server errors or claim the operation succeeded", async () => {
  const f = fixture(async () => { throw new Error("private-data") })
  await f.command.run("pause 30m")
  await f.command.run("resume")
  assert.equal(f.dialogs.length, 2)
  for (const { message } of f.dialogs) {
    assert.match(message, /check .*status/i)
    assert.doesNotMatch(message, /private-data|paused|resumed/i)
  }
})

test("stats defaults to seven days and sends only a supported period and the active session", async () => {
  const periods = ["today", "7d", "30d", "all"]
  const { stats, clearStats } = statusRpc.methods
  assert.deepEqual(stats.input.properties.period.enum, periods)
  assert.deepEqual(stats.input.required, ["sessionID", "period"])
  assert.deepEqual(clearStats.input.required, ["sessionID"])
  for (const method of [stats, clearStats]) {
    assert.equal(method.input.additionalProperties, false)
    assert.deepEqual(method.output, { type: "string" })
  }

  const f = fixture(async () => "Confirmed substitutions: 3")
  f.route.sessionID = "ses_two"
  await f.command.run(" stats ")
  for (const period of periods) await f.command.run("stats " + period)
  assert.deepEqual(f.calls, ["7d", ...periods].map(period => [
    "stats", { sessionID: "ses_two", period }, { location: { directory: "/project/ses_two" } },
  ]))
  assert.deepEqual(f.confirmations, [])
  assert.equal(f.dialogs.length, f.calls.length)
  for (const { message } of f.dialogs) assert.equal(message, "Confirmed substitutions: 3")
})

test("stats clear confirms the scope across sessions before requesting deletion", async () => {
  const f = fixture(async () => "Statistics cleared. Collection is disabled.")
  const pending = f.command.run("stats clear")
  assert.deepEqual(f.calls, [])
  const [prompt] = f.confirmations
  assert.match(prompt.title, /clear all routing statistics/i)
  assert.match(prompt.message, /plugin across all sessions at this OpenCode location/i)
  assert.match(prompt.message, /routing is unchanged/i)
  await pending
  assert.deepEqual(f.calls, [
    ["clearStats", { sessionID: "ses_one" }, { location: { directory: "/project/ses_one" } }],
  ])
  assert.equal(f.dialogs[0].message, "Statistics cleared. Collection is disabled.")
})

test("stats clear ignores cancelled, dismissed and stale confirmations", async () => {
  for (const answer of [false, undefined]) {
    const f = fixture(undefined, async () => answer)
    await f.command.run("stats clear")
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.dialogs, [])
  }

  for (const leave of [f => { f.route.sessionID = "ses_two" }, f => f.dispose()]) {
    const f = fixture()
    const pending = f.command.run("stats clear")
    leave(f)
    await pending
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.dialogs, [])
  }

  const f = fixture()
  await Promise.all([f.command.run("stats clear"), f.command.run("stats today")])
  assert.deepEqual(f.calls.map(([name]) => name), ["stats"])
  assert.equal(f.dialogs.length, 1)
})

test("statistics errors stay private and late replies cannot appear in another tab", async () => {
  const f = fixture(async () => { throw new Error("private-server-details") })
  await f.command.run("stats")
  await f.command.run("stats clear")
  assert.match(f.dialogs[0].message, /unavailable/i)
  assert.match(f.dialogs[1].message, /check .*stats all/i)
  assert.doesNotMatch(JSON.stringify(f.dialogs), /private-server-details|cleared/i)

  for (const command of ["stats", "stats clear"]) {
    const pending = fixture(async () => {
      pending.route.sessionID = "ses_two"
      return "Late reply"
    })
    await pending.command.run(command)
    assert.equal(pending.calls.length, 1)
    assert.deepEqual(pending.dialogs, [])
  }
})

test("statistics use the active workspace and reject confirmation after a workspace change", async () => {
  const f = fixture()
  f.route.workspaceID = "workspace-a"
  await f.command.run("stats")
  assert.deepEqual(f.calls[0][2].location, { directory: "/project/ses_one", workspaceID: "workspace-a" })
  const clearing = f.command.run("stats clear")
  f.route.workspaceID = "workspace-b"
  await clearing
  assert.equal(f.calls.length, 1)
})
