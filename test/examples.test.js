import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { parse } from "jsonc-parser"
import { createRouter, parseRef } from "../src/router.js"

function example(name) {
  const errors = []
  const config = parse(readFileSync(name, "utf8"), errors)
  assert.deepEqual(errors, [], name)
  return config.plugins[0]
}

test("the npm guide matches both bundled configurations and their provider boundaries", () => {
  const readme = readFileSync("README.md", "utf8")
  const section = readme.split(/^### Configuration$/m)[1]?.split(/^#{1,3} /m)[0]
  assert.ok(section, "Missing Configuration section")
  const snippets = [...section.matchAll(/^```json\n([\s\S]*?)\n```/gm)]
  assert.equal(snippets.length, 2, "Expected one configuration for each provider setup")
  const [single, multi] = snippets.map(match => JSON.parse(match[1]).plugins[0])
  const omni = example("examples/opencode.jsonc")
  const direct = example("examples/cross-provider.jsonc")
  assert.deepEqual(single.options.models, omni.options.models)
  assert.deepEqual(multi, direct)
  const days = ["mon", "tue", "wed", "thu", "fri"]
  const windows = [
    { days, start: "01:00", end: "04:00" },
    { days, start: "06:00", end: "10:00" },
  ]
  for (const [entry, crossProvider] of [[single, false], [omni, false], [multi, true]]) {
    assert.equal(entry.package, omni.package)
    const router = createRouter(entry.options)
    assert.equal(router.crossProvider, crossProvider)
    assert.ok(router.sources.length)
    for (const source of router.sources) {
      const model = entry.options.models[source]
      assert.equal(model.timezone, "UTC")
      assert.deepEqual(model.windows, windows)
      const route = router.route(parseRef(source), new Date("2026-12-21T06:00:00Z"))
      assert.deepEqual(route.target, parseRef(model.fallback))
      assert.equal(route.crossesProvider, crossProvider)
    }
  }
})
