import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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

test("the named schedule in the README matches the bundled example and its preview", () => {
  const file = "examples/named-schedules.jsonc"
  const readme = readFileSync("README.md", "utf8")
  const section = readme.split(/^## Share a named schedule$/m)[1]?.split(/^## /m)[0]
  assert.ok(section, "Missing named schedule example")
  const snippet = section.match(/^```json\n([\s\S]*?)\n```/m)
  assert.ok(snippet, "Missing named schedule configuration")
  assert.deepEqual(JSON.parse(snippet[1]), { plugins: [example(file)] })

  const args = ["src/preview.js", file, "2027-01-08T06:00:00Z", "primary"]
  assert.ok(section.includes("node " + args.join(" ")))
  const output = execFileSync(process.execPath, args, { encoding: "utf8" })
  assert.equal(section.match(/^```text\n([\s\S]*?)```/m)?.[1], output)
})

test("the README exclusion skips both windows on one Friday only", () => {
  const readme = readFileSync("README.md", "utf8")
  const section = readme.split(/^## Skip public holidays and other dates$/m)[1]?.split(/^## /m)[0]
  const snippet = section?.match(/^```json\n([\s\S]*?)\n```/m)
  assert.ok(snippet, "Missing date exclusion example")
  const rule = JSON.parse(snippet[1])
  const source = "omni-route/ds/deepseek-v4-pro"
  const { options } = example("examples/opencode.jsonc")
  assert.deepEqual(rule, { ...options.models[source], excludeDates: ["2027-01-01"] })
  const router = createRouter({ models: { [source]: rule } })
  for (const time of ["01:00", "06:00"]) {
    const target = day => router.route(parseRef(source), new Date(`2027-01-${day}T${time}:00Z`)).target
    assert.deepEqual(target("01"), parseRef(source))
    assert.deepEqual(target("08"), parseRef(rule.fallback))
  }
})

test("the README and bundled examples pin the package version from the manifest", () => {
  const { name, version } = JSON.parse(readFileSync("package.json", "utf8"))
  const spec = name + "@" + version
  for (const file of ["examples/opencode.jsonc", "examples/cross-provider.jsonc", "examples/named-schedules.jsonc", "examples/ordered-fallbacks.jsonc"]) {
    assert.equal(example(file).package, spec, file)
  }
  const readme = readFileSync("README.md", "utf8")
  const pins = readme.match(/@ooaklee\/opencode-model-windows@[\w.+-]+/g)
  assert.ok(pins?.length, "Missing README package pins")
  for (const pin of pins) assert.equal(pin, spec)
})

test("the ordered fallback example matches the README and previews both choices", () => {
  const file = "examples/ordered-fallbacks.jsonc"
  const section = readFileSync("README.md", "utf8").split("## Choose an ordered fallback")[1].split("\n## ")[0]
  const snippet = section.match(/^```json\n([\s\S]*?)\n```/m)
  assert.deepEqual(JSON.parse(snippet[1]), { plugins: [example(file)] })
  const output = execFileSync(process.execPath, ["src/preview.js", file, "2027-01-08T08:00:00Z"], { encoding: "utf8" })
  assert.match(output, /availability unverified.*lab\/fast#low, lab\/backup/)
})

test("the statistics example validates offline and reproduces the README estimate", async () => {
  const { estimate, formatStatistics } = await import("../src/estimate.js")
  const file = "examples/statistics.jsonc"
  const section = readFileSync("README.md", "utf8").split(/^## Local routing statistics$/m)[1].split(/^## /m)[0]
  const { options } = example(file)
  const snippet = section.match(/^```json\n([\s\S]*?)\n```/m)[1]
  assert.deepEqual(JSON.parse(snippet).statistics, options.statistics)
  const { statistics } = createRouter(options)
  const tokens = { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const record = {
    preferred: "lab/primary", serving: "lab/backup", source: statistics.source, currency: statistics.currency,
    ...estimate(statistics, parseRef("lab/primary"), parseRef("lab/backup"), tokens),
  }
  assert.equal(section.match(/^```text\n([\s\S]*?)\n```/m)[1], formatStatistics([record], "today"))
  execFileSync(process.execPath, ["src/preview.js", "--check", file])
})
