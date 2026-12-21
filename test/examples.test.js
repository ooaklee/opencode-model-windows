import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { parse } from "jsonc-parser"
import { createRouter } from "../src/router.js"

function example(name) {
  const errors = []
  const config = parse(readFileSync(name, "utf8"), errors)
  assert.deepEqual(errors, [], name)
  return config.plugins[0]
}

test("the npm guide and bundled examples use the same package and weekday windows", () => {
  const readme = readFileSync("README.md", "utf8")
  const snippet = readme.match(/^## Install from npm$[\s\S]*?^```json\n([\s\S]*?)\n```/m)
  assert.ok(snippet, "Missing npm configuration example")
  const [guide] = JSON.parse(snippet[1]).plugins
  const omni = example("examples/opencode.jsonc")
  const direct = example("examples/cross-provider.jsonc")
  assert.deepEqual(guide.options.models, omni.options.models)
  const days = ["mon", "tue", "wed", "thu", "fri"]
  const windows = [
    { days, start: "01:00", end: "04:00" },
    { days, start: "06:00", end: "10:00" },
  ]
  for (const entry of [guide, omni, direct]) {
    assert.equal(entry.package, omni.package)
    assert.ok(createRouter(entry.options).sources.length)
    for (const model of Object.values(entry.options.models)) {
      assert.equal(model.timezone, "UTC")
      assert.deepEqual(model.windows, windows)
    }
  }
})
