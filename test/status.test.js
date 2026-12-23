import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createPlugin } from "../src/plugin.js"
import { parseRef } from "../src/router.js"

const primary = parseRef("lab/primary#high")
const backup = parseRef("lab/backup#low")
const other = parseRef("other/backup#low")
const peak = { timezone: "UTC", windows: [{ start: "06:00", end: "10:00" }] }
const named = {
  schedules: { peak },
  models: { "lab/primary": { schedule: "peak", fallback: "lab/backup#low" } },
}
const cross = {
  crossProvider: true,
  models: { "lab/primary": { ...peak, fallback: "other/backup#low" } },
}
const saved = { selected: other, preferred: primary }
const response = model => ({
  type: "assistant", model, finish: "stop", time: { created: 10, completed: 11 },
  credentialID: "secret-credential", content: [{ type: "text", text: "secret-reply" }],
})

async function status({
  options = named, session = { model: primary }, record, messages = [], delivery,
  catalogue = [primary, backup, other], at = "2027-01-08T08:32:00Z",
} = {}) {
  const sessionID = "ses_one"
  const location = { directory: "/secret-directory" }
  const current = { id: sessionID, time: { created: 1 }, location, ...session }
  const before = structuredClone({ current, record })
  const calls = []
  const read = result => async input => {
    calls.push(input.sessionID)
    return result
  }
  const writes = []
  const write = async () => { writes.push("unexpected inference") }
  let handlers, prompt
  const cleanup = await createPlugin(() => new Date(at)).setup({
    options, location,
    rpc: { register: async (_, methods) => {
      handlers = methods
      return { dispose() {} }
    } },
    session: {
      get: read(current), context: read(messages),
      hook: async (name, handler) => {
        if (name === "prompt") prompt = handler
        return { dispose() {} }
      },
      switchModel: async () => {
        writes.push("switch")
        throw new Error("secret-switch-error")
      },
      prompt: write, generate: write, synthetic: write,
    },
    storage: {
      async get(key) {
        calls.push(key)
        if (key === "session:" + sessionID) return record
      },
      async set(_, value) {
        writes.push("save")
        record = value
      },
      async remove() {
        writes.push("remove")
        record = undefined
      },
    },
    event: { async *subscribe() {} },
    model: { list: async () => ({ data: catalogue.map(model => ({
      ...model, enabled: true, variants: [{ id: model.variant }],
    })) }) },
  })
  try {
    // The rejected prompt saves and rolls back its pin. Reading status must do neither.
    if (delivery) await prompt({ sessionID, delivery })
    const report = await handlers.status({ sessionID })
    assert.deepEqual(writes, delivery === "steer" ? ["save", "switch", "remove"] : [])
    assert.deepEqual({ current, record }, before)
    assert.ok(calls.every(key => key === sessionID || key === "session:" + sessionID || key === "pause:" + sessionID))
    assert.doesNotMatch(report, /secret-|ses_two/)
    return report
  } finally {
    await cleanup()
  }
}

test("status separates the pin, last successful same-provider response and next scheduled fallback", async () => {
  const report = await status({ messages: [
    response(primary),
    { type: "user", text: "secret-prompt" },
    response(backup),
    { ...response(primary), error: { message: "secret-error" } },
    { ...response(primary), finish: "error" },
    { ...response(primary), time: { created: 12 } },
    { type: "model-switched", model: primary },
    { ...response(parseRef("secret-provider/foreign")), sessionID: "ses_two" },
  ] })
  assert.match(report, /^Selection: lab\/primary#high$/m)
  assert.match(report, /^Preferred: lab\/primary#high$/m)
  assert.match(report, /^Last confirmed: lab\/backup#low$/m)
  assert.match(report, /^Predicted: lab\/backup#low$/m)
  assert.match(report, /^Schedule: .*peak/m)
  assert.match(report, /^Local time: .*08:32.*UTC/m)
  assert.match(report, /^Active window: .*06:00.*10:00/m)
  assert.match(report, /^Next change: .*10:00.*lab\/primary#high/m)
})

test("status reads pending restoration without treating a switch or queued prompt as a response", async () => {
  const report = await status({
    options: cross, record: saved, session: { model: other }, delivery: "queue", at: "2027-01-08T10:00:00Z",
    messages: [{ type: "model-switched", model: other }, { type: "user", text: "secret-queued" }],
  })
  assert.match(report, /^Selection: other\/backup#low$/m)
  assert.match(report, /^Preferred: lab\/primary#high$/m)
  assert.match(report, /^Last confirmed: unknown$/m)
  assert.match(report, /^Predicted: lab\/primary#high$/m)
  assert.match(report, /^Schedule: .*inline/im)
  assert.match(report, /restor/i)
  assert.match(report, /Last skipped switch: .*queued/i)
})

test("a rejected switch is explained without confirming the predicted model", async t => {
  t.mock.method(console, "warn", () => {})
  const report = await status({ options: cross, delivery: "steer" })
  assert.match(report, /^Selection: lab\/primary#high$/m)
  assert.match(report, /^Last confirmed: unknown$/m)
  assert.match(report, /^Predicted: other\/backup#low$/m)
  assert.match(report, /OpenCode rejected the switch/)
})

test("a manual variant change ignores a stale preference and reports no matching rule", async () => {
  const report = await status({ options: cross, record: saved, session: { model: { ...other, variant: "manual" } } })
  assert.match(report, /^Preferred: other\/backup#manual$/m)
  assert.match(report, /^Predicted: other\/backup#manual$/m)
  assert.match(report, /no .*rule|schedule: none/i)
  assert.doesNotMatch(report, /lab\/primary/)
})

test("an unpinned session does not infer the next route from the last response", async () => {
  const report = await status({ session: {}, messages: [response(backup)] })
  assert.match(report, /^Last confirmed: lab\/backup#low$/m)
  assert.match(report, /^Preferred: unknown$/m)
  assert.match(report, /^Predicted: unknown$/m)
  assert.match(report, /pin/i)
})

test("an unavailable fallback keeps the selection and a failed attempt never confirms it", async () => {
  const report = await status({
    catalogue: [primary], messages: [{ ...response(backup), finish: "error", error: { message: "secret-error" } }],
  })
  assert.match(report, /^Predicted: lab\/primary#high$/m)
  assert.match(report, /^Last confirmed: unknown$/m)
  assert.match(report, /unavailable/i)
})

test("status honours exclusions on the schedule's local date", async () => {
  const schedule = { ...peak, timezone: "Asia/Shanghai", excludeDates: ["2027-01-08"] }
  const report = await status({ options: { ...named, schedules: { peak: schedule } }, at: "2027-01-07T23:30:00Z" })
  assert.match(report, /^Local time: .*07:30.*Asia\/Shanghai/m)
  assert.match(report, /^Predicted: lab\/primary#high$/m)
  assert.match(report, /exclu/i)
})

test("a fork cannot claim a copied response and an all-day rule has no change within eight days", async () => {
  const report = await status({
    session: { model: primary, time: { created: 20 }, fork: { sessionID: "ses_two" } },
    messages: [response(parseRef("secret-provider/parent"))],
    options: { models: { "lab/primary": { windows: [{ start: "00:00", end: "00:00" }], fallback: "lab/backup#low" } } },
  })
  assert.match(report, /^Last confirmed: unknown$/m)
  assert.match(report, /^Next change: .*(8|eight) days/im)
})

test("status cannot reveal another location's selection or responses", async () => {
  const report = await status({
    session: { model: parseRef("secret-provider/primary"), location: { directory: "/secret-other" } },
    messages: [response(parseRef("secret-provider/response"))],
  })
  assert.match(report, /unavailable/i)
})

test("a manual selection cancels the pending switch on the next prompt", async () => {
  const report = await status({ options: cross, record: saved })
  assert.match(report, /^Predicted: lab\/primary#high$/m)
  assert.match(report, /manual selection/i)
})

test("a failed restoration can still use the current pin's same-provider fallback", async () => {
  const options = {
    crossProvider: true,
    models: {
      ...cross.models,
      "other/backup": { windows: [{ start: "10:00", end: "11:00" }], fallback: "other/alternative" },
    },
  }
  const report = await status({
    options, record: saved, session: { model: other }, at: "2027-01-08T10:15:00Z",
    catalogue: [other, parseRef("other/alternative")],
  })
  assert.match(report, /^Selection: other\/backup#low$/m)
  assert.match(report, /^Predicted: other\/alternative$/m)
  assert.match(report, /unavailable/i)
})

test("the README status demonstration matches the shared schedule example", async () => {
  const readme = readFileSync("README.md", "utf8")
  const section = readme.split("## Check session status")[1].split("\n## ")[0]
  const { plugins } = JSON.parse(readFileSync("examples/named-schedules.jsonc", "utf8"))
  const model = parseRef("lab/fast")
  const target = parseRef("lab/backup-fast")
  const report = await status({
    options: plugins[0].options, session: { model }, messages: [response(target)], catalogue: [model, target],
  })
  assert.ok(section.includes("\n" + report + "\n"))
})

test("status predicts the first available alternative through a nested schedule", async () => {
  const options = {
    crossProvider: true,
    models: {
      "lab/primary": { ...peak, fallbacks: ["lab/middle", "lab/backup#low"] },
      "lab/middle": { ...peak, fallbacks: ["other/backup#missing", "other/backup#low"] },
    },
  }
  const first = await status({ options })
  assert.match(first, /^Predicted: other\/backup#low$/m)
  const second = await status({ options, catalogue: [primary, backup] })
  assert.match(second, /^Predicted: lab\/backup#low$/m)
  const exhausted = await status({ options, catalogue: [primary] })
  assert.match(exhausted, /^Predicted: lab\/primary#high$/m)
  assert.match(exhausted, /no available fallback/i)
})
