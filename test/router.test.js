import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../src/index.js"
import { createRouter, parseRef } from "../src/router.js"
import { execFileSync } from "node:child_process"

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
})
