import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../src/preview.js", import.meta.url))
// Allow all day so a point-in-time preview would never visit the fallback.
const rule = fallback => ({
  mode: "allow", windows: [{ start: "00:00", end: "00:00" }],
  ...(Array.isArray(fallback) ? { fallbacks: fallback } : { fallback }),
})
const models = { "lab/primary": rule("lab/backup#fast") }
const primary = { providerID: "lab", id: "primary" }
const backup = { providerID: "lab", id: "backup", variants: [{ id: "slow" }] }

function check(t, options, catalogue) {
  const cwd = mkdtempSync(join(tmpdir(), "model-windows-check-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const json = typeof options === "string" ? options : JSON.stringify(options)
  writeFileSync(join(cwd, "opencode.jsonc"), `{
    // Ignore unrelated settings.
    "provider": { "lab": { "options": { "apiKey": "private-config" } } },
    "plugins": [{ "package": "@ooaklee/opencode-model-windows@0.4.0", "options": ${json} },],
  }`)
  const args = [cli, "--check", "opencode.jsonc"]
  if (catalogue !== undefined) {
    args.push("--catalogue", "models.json")
    if (catalogue !== null) {
      const data = typeof catalogue === "string" ? catalogue : JSON.stringify(catalogue)
      writeFileSync(join(cwd, "models.json"), data)
    }
  }
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8" })
  if (result.error) throw result.error
  assert.doesNotMatch(result.stdout + result.stderr, /private-config|private-catalogue/)
  return result
}

test("--check rejects missing arguments and positional preview timestamps", () => {
  for (const args of [[], ["opencode.jsonc", "--catalogue"], ["opencode.jsonc", "2027-01-01T00:00Z"]]) {
    const { status, stderr } = spawnSync(process.execPath, [cli, "--check", ...args], { encoding: "utf8" })
    assert.equal(status, 1)
    assert.match(stderr, /Usage:[\s\S]*--check.*--catalogue/)
  }
})

test("--check counts shared windows once and skips the catalogue by default", t => {
  const { status, stdout, stderr } = check(t, {
    schedules: { peak: { windows: [{ start: "01:00", end: "04:00" }, { start: "06:00", end: "10:00" }] } },
    models: {
      "lab/first": { schedule: "peak", fallback: "lab/backup" },
      "lab/second": { schedule: "peak", fallback: "lab/backup#fast" },
    },
  })
  assert.equal(status, 0, stderr)
  assert.match(stdout, /2 rules, 2 windows/)
  assert.match(stdout, /catalogue not checked/i)
})

test("--check warns when there are no rules or no enabled request kinds", t => {
  for (const options of [{}, { kinds: [], models }]) {
    const { status, stdout, stderr } = check(t, options)
    assert.equal(status, 0, stderr)
    assert.match(stdout + stderr, /routing disabled/i)
  }
})

test("--check warns if any cross-provider choice cannot run without primary requests", t => {
  for (const fallback of ["other/backup", ["lab/first", "other/backup"]]) {
    const { status, stdout, stderr } = check(t, {
      crossProvider: true, kinds: ["compaction"], models: { "lab/primary": rule(fallback) },
    })
    assert.equal(status, 0, stderr)
    assert.match(stdout + stderr, /cross-provider routing disabled.*primary/i)
  }
})

for (const [name, options, error] of [
  ["duplicate keys", '{"models":{"lab/a":{},"lab\\u002fa":{}}}', /duplicate model key/i],
  ["unused schedules", { schedules: {
    bad: { timezone: "Invalid/Zone", windows: [{ start: "01:00", end: "02:00" }] },
  } }, /bad.*time.?zone/i],
  ["windows", { models: { "lab/a": { windows: [], fallback: "lab/b" } } }, /window/i],
  ["references", { models: { "lab/a": rule("bad") } }, /provider\/model/],
  ["provider permissions", { models: { "lab/a": rule("other/b") } }, /crossProvider/],
  ["cycles", { models: { "lab/a": rule("lab/a") } }, /cycle/i],
  ["hop limits", { models: {
    "lab/a": rule("lab/b"), "lab/b": rule("lab/c"), "lab/c": rule("lab/d"), "lab/d": rule("lab/e"),
  } }, /three-hop/],
]) {
  test(`--check applies preview and runtime validation to ${name}`, t => {
    const { status, stderr } = check(t, options)
    assert.equal(status, 1)
    assert.match(stderr, error)
  })
}

test("--check accepts nested model IDs, a supported variant and implicit default across providers", t => {
  const { status, stdout, stderr } = check(t, {
    crossProvider: true,
    models: { "lab/primary": rule("lab/backup#slow"), "lab/backup": rule("other/nested/model#default") },
  }, [primary, backup, { providerID: "other", id: "nested/model" }])
  assert.equal(status, 0, stderr)
  assert.match(stdout, /2 rules, 2 windows/)
  assert.match(stdout, /catalogue checked: 4 model references/i)
})

test("--check reports all unavailable references once, even outside a fallback window", t => {
  const { status, stderr } = check(t, { models: { ...models, "lab/missing": rule("lab/backup#fast") } }, [
    { ...primary, enabled: false }, backup, { providerID: "other", id: "missing", name: "private-catalogue" },
  ])
  assert.equal(status, 1)
  assert.match(stderr, /disabled.*lab\/primary/i)
  assert.match(stderr, /missing.*lab\/missing/i)
  assert.match(stderr, /unsupported variant.*lab\/backup#fast/i)
  assert.equal(stderr.match(/lab\/backup#fast/g).length, 1)
})

test("--check validates fallbacks even with routing disabled", t => {
  const { status, stderr } = check(t, { kinds: [], models }, [primary])
  assert.equal(status, 1)
  assert.match(stderr, /missing.*lab\/backup#fast/i)
})

test("--check verifies every alternative and nested variant once even when earlier choices work", t => {
  const options = { models: {
    "lab/primary": rule(["lab/backup#slow", "lab/second", "lab/missing"]),
    "lab/second": rule(["lab/backup#fast", "lab/missing"]),
  } }
  const second = { providerID: "lab", id: "second" }
  const failed = check(t, options, [primary, backup, { ...second, enabled: false }])
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /disabled.*lab\/second/i)
  assert.match(failed.stderr, /missing.*lab\/missing/i)
  assert.equal(failed.stderr.match(/lab\/missing/g).length, 1)
  assert.match(failed.stderr, /unsupported variant.*lab\/backup#fast/i)
  assert.doesNotMatch(failed.stderr, /lab\/backup#slow/)

  const nestedOnly = check(t, options, [primary, backup, second, { providerID: "lab", id: "missing" }])
  assert.equal(nestedOnly.status, 1)
  assert.match(nestedOnly.stderr, /unsupported variant.*lab\/backup#fast/i)
  assert.doesNotMatch(nestedOnly.stderr, /missing model|disabled model/i)

  const passed = check(t, options, [
    primary, { ...backup, variants: [{ id: "fast" }, { id: "slow" }] }, second, { providerID: "lab", id: "missing" },
  ])
  assert.equal(passed.status, 0, passed.stderr)
  assert.match(passed.stdout, /catalogue checked: 5 model references/i)
})

test("--check distinguishes an unreadable or malformed catalogue from invalid targets", t => {
  for (const catalogue of [
    null, "private-catalogue {", {}, [primary, primary], [primary, { ...backup, variants: ["fast"] }],
  ]) {
    const { status, stderr } = check(t, { models }, catalogue)
    assert.equal(status, 1)
    assert.match(stderr, /cannot read model catalogue/i)
    assert.doesNotMatch(stderr, /lab\//)
  }
})
