import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../src/index.js"
import { createRouter, parseRef } from "../src/router.js"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const a = "omni-route/ds/deepseek-v4-pro"
const b = "omni-route/zai/glm-5.3"
const c = "omni-route/kmc/k3.1-pro"
const always = fallback => ({ windows: [{ start: "00:00", end: "00:00" }], fallback })
const source = parseRef(a + "#max")

test("pinned model returns at the exclusive end of the block, even after a chain", () => {
  const router = createRouter({ models: {
    [a]: { windows: [{ start: "06:00", end: "10:00" }], fallback: b },
    [b]: always(c + "#high"),
  } })
  assert.deepEqual(router.route(source, new Date("2026-12-18T09:59:59Z")).target,
    { providerID: "omni-route", id: "kmc/k3.1-pro", variant: "high" })
  assert.equal(router.route(source, new Date("2026-12-18T10:00:00Z")).target, source)
})

test("a date exclusion stops a fallback chain at the excluded rule and preserves its variant", () => {
  const router = createRouter({ models: {
    [a]: always(b + "#low"),
    [b]: { ...always(c), excludeDates: ["2027-01-01"] },
  } })
  assert.deepEqual(router.route(source, new Date("2027-01-01T06:00Z")).target, parseRef(b + "#low"))
  assert.deepEqual(router.route(source, new Date("2027-01-02T06:00Z")).target, parseRef(c))
})

test("reject ambiguous or unsupported routes before registering any hook", () => {
  for (const bad of ["/a", "p/", "p/a//b", "p/a#", "p/a##b", "p/a b", "no-provider"]) {
    assert.throws(() => parseRef(bad))
  }
  assert.throws(() => createRouter({ models: { [a]: always("other/zai/glm") } }), /same OpenCode provider/)
  assert.throws(() => createRouter({ models: { [a]: always(b), [b]: always(a) } }), /cycle/)
  assert.throws(() => createRouter({ models: {
    "p/a": always("p/b"), "p/b": always("p/c"), "p/c": always("p/d"), "p/d": always("p/e"),
  } }), /three-hop/)
  assert.throws(() => createRouter({ models: { [a]: { ...always(b), timeZone: "UTC" } } }), /timeZone/)
  assert.throws(() => createRouter({ kinds: ["primry"] }), /kinds/)
})

test("cross-provider fallback requires explicit boolean opt-in", () => {
  const models = { [a]: always("zai/glm") }
  assert.equal(createRouter({}).crossProvider, false)
  assert.throws(() => createRouter({ models, crossProvider: false }), /crossProvider/)
  for (const crossProvider of [null, 1, "true", {}]) {
    assert.throws(() => createRouter({ models, crossProvider }), /crossProvider must be boolean/)
  }
  const router = createRouter({ crossProvider: true, models })
  assert.equal(router.crossProvider, true)
  assert.deepEqual(router.route(source, new Date()).target, parseRef("zai/glm"))
  assert.equal(source.variant, "max")
  assert.throws(() => createRouter({ crossProvider: true, models: { ...models, "zai/glm": always(a) } }), /cycle/)
})

test("only active primary routes cross providers, including chains that return to the source provider", () => {
  const models = {
    [a]: always(b),
    [b]: { windows: [{ start: "06:00", end: "10:00" }], fallback: "zai/glm#low" },
    "zai/glm": always(c + "#high"),
  }
  const router = createRouter({ crossProvider: true, models, kinds: ["primary", "compaction", "title", "generate"] })
  const start = new Date("2026-12-18T06:00:00Z")
  const end = new Date("2026-12-18T10:00:00Z")
  assert.deepEqual(router.route(source, start), {
    target: parseRef(c + "#high"), path: [a + "#max", b, "zai/glm#low", c + "#high"], crossesProvider: true,
  })
  for (const kind of ["compaction", "title", "generate"]) {
    assert.deepEqual(router.route(source, start, kind), { target: source, path: [a + "#max"], crossesProvider: false })
    assert.deepEqual(router.route(source, end, kind), {
      target: parseRef(b), path: [a + "#max", b], crossesProvider: false,
    })
  }
  const disabled = createRouter({ crossProvider: true, models, kinds: ["compaction"] })
  assert.equal(disabled.route(source, start).target, source)
})

async function fixture(fallback, list, options = {}) {
  let hook, disposed = false
  const cleanup = await plugin.setup({
    options: { models: { [a]: always(fallback) }, ...options },
    session: { hook: async (name, handler) => {
      assert.equal(name, "experimental.model.resolve")
      hook = handler
      return { dispose: async () => { disposed = true } }
    } },
    model: { list },
  })
  return {
    async resolve(model, kind = "primary") {
      const event = { model, kind, sessionID: "test", agent: "build" }
      await hook(event)
      return event.model
    },
    async close() { await cleanup(); assert.ok(disposed) },
  }
}

test("plugin changes only the request, strips source variant, and skips auxiliary kinds", async () => {
  let calls = 0
  const app = await fixture(b, async () => {
    calls++
    return { data: [{ ...parseRef(b), enabled: true, variants: [] }] }
  })
  assert.equal(await app.resolve(source, "title"), source)
  assert.equal(await app.resolve(source, "generate"), source)
  const manual = parseRef(b)
  assert.equal(await app.resolve(manual), manual)
  assert.equal(calls, 0)
  assert.deepEqual(await app.resolve(source), parseRef(b))
  assert.deepEqual(await app.resolve(source, "compaction"), parseRef(b))
  assert.equal(source.variant, "max")
  await app.close()
})

test("rechecks the dynamic catalogue, reports missing routes and never forwards an invalid variant", async t => {
  const warnings = t.mock.method(console, "warn", () => {})
  const target = parseRef(b)
  const results = [null, [], [{ ...target, enabled: false }], [target], [{ ...target, variants: [{ id: "low" }] }]]
  const app = await fixture(b + "#low", async () => {
    const data = results.shift()
    if (!data) throw new Error("unavailable")
    return { data }
  })
  for (let i = 0; i < 4; i++) assert.equal(await app.resolve(source), source)
  assert.equal(warnings.mock.callCount(), 4)
  assert.deepEqual(await app.resolve(source), { ...target, variant: "low" })
})

test("preview shows the weekday wrap across the weekend", () => {
  const output = execFileSync(process.execPath, ["src/preview.js", "examples/opencode.jsonc", "2026-12-18T10:00:00Z"], { encoding: "utf8" })
  assert.match(output, /unchanged/)
  assert.match(output, /2026-12-21T01:00:00.000Z -> omni-route\/zai\/glm-5.3/)
  assert.doesNotMatch(output, /switch providers|Provider switches/)
})

test("preview explains prompt boundaries and skips cross-provider routes during compaction", t => {
  const dir = mkdtempSync(join(tmpdir(), "model-windows-preview-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "opencode.jsonc")
  const options = { crossProvider: true, models: {
    "deepseek/pro": { windows: [{ start: "06:00", end: "10:00" }], fallback: "zai/glm#low" },
  } }
  writeFileSync(file, JSON.stringify({ plugins: [{ package: "@ooaklee/opencode-model-windows", options }] }))
  const preview = kind => execFileSync(process.execPath,
    ["src/preview.js", file, "2026-12-18T06:00:00Z", kind], { encoding: "utf8" })
  const primary = preview("primary")
  assert.match(primary, /non-queued user prompt in an idle session with a pinned model/)
  assert.match(primary, /restores the original selection/)
  assert.match(primary, /deepseek\/pro -> zai\/glm#low/)
  assert.match(primary, /2026-12-18T10:00:00.000Z -> deepseek\/pro/)
  const compaction = preview("compaction")
  assert.match(compaction, /Only primary user prompts/)
  assert.match(compaction, /deepseek\/pro \(unchanged\)/)
  assert.doesNotMatch(compaction, /zai\/glm/)
})
