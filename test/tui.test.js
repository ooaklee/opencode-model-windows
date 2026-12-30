import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { statusRpc } from "../src/rpc.js"
import tui from "../src/tui.js"

function fixture(reply = async () => "Preferred model: lab/primary", confirm = async () => true) {
  const route = { type: "session", sessionID: "ses_one" }
  const location = {}
  const calls = []
  const dialogs = []
  const confirmations = []
  const model = { providerID: "other", id: "backup", variant: "low" }
  const warnings = []
  let command, panel
  const dispose = tui.setup({
    client: {
      rpc(definition) {
        assert.equal(definition, statusRpc)
        const call = name => (...args) => {
          calls.push([name, ...args])
          return reply()
        }
        return { status: call("status"), stats: call("stats"), pause: call("pause"), resume: call("resume"), clearStats: call("clearStats") }
      },
    },
    keymap: {
      layer(factory) {
        const layer = factory()
        assert.equal(layer.mode, "global")
        command = layer.commands[0]
        panel = layer.commands[1]
      },
    },
    data: { session: { get: id => ({ model, location: { directory: "/project/" + id, ...location } }) } },
    ui: {
      router: { current: () => route },
      dialog: {
        alert: async options => { dialogs.push(options) },
        confirm: async options => { confirmations.push(options); return confirm() },
      },
      toast: { show: options => warnings.push(options.message) },
    },
  })
  return { route, location, command, panel, calls, dialogs, warnings, confirmations, model, dispose }
}

test("the installed panel view parses without a JSX transform", () => {
  // OpenCode 2.2.7 skips its Solid transform for modules under node_modules.
  execFileSync(process.execPath, ["--check", "src/panel-view.js"])
})

test("the optional panel has a palette entry and unsupported hosts keep the text commands", async () => {
  const f = fixture()
  assert.equal(f.panel.palette, true)
  assert.deepEqual(f.panel.slash, { name: "model-windows-panel" })
  // Plain Node lacks the optional OpenCode UI runtime. Both panel entry points fail locally.
  await f.panel.run()
  await f.command.run("panel")
  assert.equal(f.warnings.length, 2)
  for (const warning of f.warnings) assert.match(warning, /Use \/model-windows status/)
  assert.deepEqual(f.calls, [])
  await f.command.run("status")
  assert.equal(f.calls[0][0], "status")
})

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
    "pause", "pause 0m", "pause -1h", "pause until 24:00", "pause 1h private-input",
    "resume private-input", "stats clear private-input", "clearStats",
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

test("stats clear explains the workspace scope before sending explicit confirmation", async () => {
  const f = fixture(async () => "Routing history cleared.")
  f.location.workspaceID = "one"
  const pending = f.command.run(" stats clear ")
  assert.deepEqual(f.calls, [])
  const [prompt] = f.confirmations
  assert.match(prompt.message, /all sessions in this workspace/i)
  assert.match(prompt.message, /cannot undo/i)
  assert.deepEqual(prompt.label, { confirm: "Clear history", cancel: "Cancel" })
  await pending
  assert.deepEqual(f.calls, [
    ["clearStats", { sessionID: "ses_one", confirmed: true }, { location: { directory: "/project/ses_one", workspaceID: "one" } }],
  ])
  assert.equal(f.dialogs[0].message, "Routing history cleared.")
})

test("stats clear never sends a cancelled, dismissed or stale confirmation", async () => {
  for (const answer of [false, undefined, "yes"]) {
    const f = fixture(undefined, async () => answer)
    await f.command.run("stats clear")
    assert.equal(f.confirmations.length, 1)
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.dialogs, [])
  }

  for (const leave of [
    f => { f.route.sessionID = "ses_two" },
    f => { f.route.type = "home" },
    f => { f.location.directory = "/other" },
    f => { f.location.workspaceID = "two" },
    f => f.command.run("invalid"),
    f => f.dispose(),
  ]) {
    const f = fixture()
    const pending = f.command.run("stats clear")
    leave(f)
    await pending
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.dialogs, [])
  }
})

test("stats clear reports disabled history and hides server errors", async () => {
  const disabled = fixture(async () => "History collection is disabled.")
  await disabled.command.run("stats clear")
  assert.equal(disabled.dialogs[0].message, "History collection is disabled.")

  const failed = fixture(async () => { throw new Error("private-details") })
  await failed.command.run("stats clear")
  assert.match(failed.dialogs[0].message, /could not confirm/i)
  assert.doesNotMatch(failed.dialogs[0].message, /private-details/)
})

test("stats clear ignores a late response in another workspace", async () => {
  const f = fixture(async () => {
    f.location.workspaceID = "two"
    return "Routing history cleared."
  })
  await f.command.run("stats clear")
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.dialogs, [])
})

test("stats requests only the current workspace report and hides errors and stale replies", async () => {
  const f = fixture(async () => "Collection disabled.")
  f.location.workspaceID = "here"
  await f.command.run(" stats ")
  assert.deepEqual(f.calls, [
    ["stats", { sessionID: "ses_one" }, { location: { directory: "/project/ses_one", workspaceID: "here" } }],
  ])
  assert.deepEqual(f.dialogs, [{ title: "Routing statistics", message: "Collection disabled." }])
  const pending = f.command.run("stats")
  f.location.workspaceID = "another"
  await pending
  assert.equal(f.dialogs.length, 1)
  const failed = fixture(async () => { throw new Error("private details") })
  await failed.command.run("stats")
  assert.match(failed.dialogs[0].message, /unavailable/i)
  assert.doesNotMatch(failed.dialogs[0].message, /private/)
})

test("stats pages repeat the group and subtotal without reading again or changing selection", async () => {
  const heading = "Workspace · 2027-01-02 to 2027-01-08 UTC\nIncomplete coverage."
  const group = ["Preferred: lab/main", "Schedule: peak · 06:00–10:00 UTC"]
  const rows = Array.from({ length: 6 }, (_, i) => "lab/" + i + "  1/6 (16.7%)")
  const subtotal = "Scheduled fallback  6/6 (100%)"
  const text = heading + "\n\n" + [...group, ...rows, subtotal].join("\n") +
    "\n\nPreferred: lab/second\nInline · Outside window UTC\nPending  1/1 (100%)\nScheduled fallback  0/1 (0%)"
  const f = fixture(async () => text)
  await f.command.run("stats")
  assert.equal(f.calls.length, 1)
  assert.equal(f.confirmations.length, 2)
  assert.deepEqual(f.confirmations[0].label, { confirm: "Next", cancel: "Close" })
  for (const [i, page] of f.confirmations.entries()) {
    assert.equal(page.message, [heading, "", ...group, ...rows.slice(i * 5, i * 5 + 5), subtotal].join("\n"))
  }
  assert.match(f.dialogs[0].title, /3\/3/)
  assert.match(f.dialogs[0].message, /Preferred: lab\/second/)
  const closed = fixture(async () => text, async () => false)
  await closed.command.run("stats")
  assert.equal(closed.confirmations.length, 1)
  assert.deepEqual(closed.dialogs, [])
  const moved = fixture(async () => text, async () => {
    moved.route.sessionID = "another"
    return true
  })
  await moved.command.run("stats")
  assert.equal(moved.confirmations.length, 1)
  assert.deepEqual(moved.dialogs, [])
})
