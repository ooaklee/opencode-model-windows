import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createRouter, parseRef } from "../src/router.js"

const cli = fileURLToPath(new URL("../src/preview.js", import.meta.url))
const defaultRule = { windows: [{ start: "01:00", end: "04:00" }], fallback: "lab/first" }

function preview(t, at, options = { models: { "lab/primary": defaultRule } }) {
  const dir = mkdtempSync(join(tmpdir(), "model-windows-preview-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "opencode.jsonc")
  const json = typeof options === "string" ? options : JSON.stringify(options)
  writeFileSync(file, `{
  "plugins": [
    { "package": "unrelated", "options": { "models": { "lab/primary": "private-value" } } },
    { "package": "@ooaklee/opencode-model-windows", "options": ${json} },
  ],
}`)
  const result = spawnSync(process.execPath, [cli, file, at, "primary"], { encoding: "utf8" })
  if (result.error) throw result.error
  assert.doesNotMatch(result.stdout + result.stderr, /private-value/)
  return result
}

for (const at of ["2026-02-30T01:00:00Z", "2026-02-29T01:00:00+03:00", "2026-04-31T23:30:00-02:00"]) {
  test(`preview rejects impossible dates before offset conversion (${at})`, t => {
    const { status, stdout, stderr } = preview(t, at)
    assert.equal(status, 1)
    assert.equal(stdout, "")
    assert.match(stderr, /date|timestamp/i)
  })
}

test("preview rejects an invalid offset with a space between date and time", t => {
  const { status, stdout, stderr } = preview(t, "2024-02-29 18:00+24:01")
  assert.equal(status, 1)
  assert.equal(stdout, "")
  assert.match(stderr, /offset/i)
})

test("preview preserves the year in a space-separated timestamp", t => {
  const { status, stdout, stderr } = preview(t, "0096-02-29 01:02:00Z")
  assert.equal(status, 0, stderr)
  assert.ok(stdout.includes("0096-02-29T01:02:00.000Z"))
})

for (const [at, utc, route] of [
  ["2024-02-29T23:30:00-02:00", "2024-03-01T01:30:00.000Z", "lab/primary -> lab/first"],
  ["2024-03-01T00:30:00+01:00", "2024-02-29T23:30:00.000Z", "lab/primary (unchanged)"],
]) {
  test(`preview accepts JSONC, separate model maps and a leap-day boundary (${at})`, t => {
    const { status, stdout, stderr } = preview(t, at)
    assert.equal(status, 0, stderr)
    assert.ok(stdout.includes(utc))
    assert.ok(stdout.includes(route))
  })
}

for (const [kind, key, duplicate] of [
  ["model", "lab/primary", "lab/primary"],
  ["model", "lab/primary", "lab\\u002fprimary"],
  ["schedule", "peak", "peak"],
  ["schedule", "peak", "p\\u0065ak"],
]) {
  test(`preview reports both locations of a duplicate ${kind} key (${duplicate})`, t => {
    const entry = start => JSON.stringify({
      windows: [{ start, end: "04:00" }],
      ...(kind === "model" && { fallback: "lab/private-value" }),
    })
    const options = `{ "${kind}s": {
    "${key}": ${entry("01:00")},
    // "${key}" inside a comment is not a key.
      "${duplicate}": ${entry("02:00")},
    } }`
    const { status, stdout, stderr } = preview(t, "2026-03-02T01:00:00Z", options)
    assert.equal(status, 1)
    assert.equal(stdout, "")
    assert.match(stderr, /duplicate/i)
    assert.ok(stderr.includes(kind))
    assert.ok(stderr.includes(key))
    assert.match(stderr, /\b5:5\b/)
    assert.match(stderr, /\b7:7\b/)
    assert.doesNotMatch(stderr, /windows|0[124]:00/)
  })
}

test("preview and runtime agree on both routes and next changes with named or inline schedules", t => {
  const peak = {
    timezone: "Asia/Kolkata",
    windows: [{ start: "01:00", end: "04:00" }, { start: "06:00", end: "10:00" }],
  }
  const models = timing => ({
    "lab/fast": { ...timing, fallback: "lab/backup-fast" },
    "lab/pro": { ...timing, fallback: "lab/backup-pro#low" },
  })
  const inline = { models: models(peak) }
  const named = { schedules: { peak }, models: models({ schedule: "peak" }) }
  const at = "2027-01-08T00:30:00Z" // 06:00 in Kolkata
  const next = "2027-01-08T04:30:00.000Z"
  const baseline = preview(t, at, inline)
  const shared = preview(t, at, named)
  assert.equal(baseline.status, 0, baseline.stderr)
  assert.equal(shared.status, 0, shared.stderr)
  assert.equal(shared.stdout, baseline.stdout)
  const router = createRouter(named)
  const lines = []
  for (const [name, { fallback }] of Object.entries(named.models)) {
    const source = parseRef(name)
    assert.deepEqual(router.route(source, new Date(at)).target, parseRef(fallback))
    assert.deepEqual(router.route(source, new Date(next)).target, source)
    lines.push(`${name} -> ${fallback}`, `  Next change: ${next} -> ${name}`)
  }
  assert.deepEqual(shared.stdout.trimEnd().split("\n").slice(1), lines)
})

test("preview shows each list in order, including nested and inactive choices, without claiming availability", t => {
  const options = {
    schedules: { peak: { windows: defaultRule.windows } },
    models: {
      "lab/primary": { schedule: "peak", fallbacks: ["lab/fast#low", "lab/backup"] },
      "lab/fast": { windows: defaultRule.windows, fallbacks: ["lab/third", "lab/fourth#default"] },
      "lab/backup": { windows: [{ start: "06:00", end: "10:00" }], fallbacks: ["lab/last"] },
    },
  }
  const { status, stdout, stderr } = preview(t, "2027-01-08T01:00:00Z", options)
  assert.equal(status, 0, stderr)
  assert.deepEqual(stdout.trimEnd().split("\n"), [
    "Schedule preview at 2027-01-08T01:00:00.000Z (primary, catalogue not checked)",
    "lab/primary -> lab/fast#low -> lab/third",
    "  Configured fallbacks (availability unverified): lab/fast#low, lab/backup",
    "  Next change: 2027-01-08T04:00:00.000Z -> lab/primary",
    "lab/fast -> lab/third",
    "  Configured fallbacks (availability unverified): lab/third, lab/fourth#default",
    "  Next change: 2027-01-08T04:00:00.000Z -> lab/fast",
    "lab/backup (unchanged)",
    "  Configured fallbacks (availability unverified): lab/last",
    "  Next change: 2027-01-08T06:00:00.000Z -> lab/last",
  ])
})

test("preview and runtime switch at both local midnights of an excluded date", t => {
  const rule = {
    timezone: "Asia/Kolkata",
    windows: [{ start: "22:00", end: "04:00" }],
    excludeDates: ["2027-01-01"],
    fallback: "lab/first",
  }
  const router = createRouter({ models: { "lab/primary": rule } })
  const source = parseRef("lab/primary")
  for (const [at, current, next, target] of [
    ["2026-12-31T18:29:59Z", "lab/primary -> lab/first", "2026-12-31T18:30:00.000Z", "lab/primary"],
    ["2026-12-31T18:30:00Z", "lab/primary (unchanged)", "2027-01-01T18:30:00.000Z", "lab/first"],
  ]) {
    const { status, stdout, stderr } = preview(t, at, { models: { "lab/primary": rule } })
    assert.equal(status, 0, stderr)
    assert.deepEqual(stdout.trimEnd().split("\n").slice(1), [current, `  Next change: ${next} -> ${target}`])
    assert.deepEqual(router.route(source, new Date(next)).target, parseRef(target))
  }
})

test("preview rejects an impossible exclusion before showing any routes", t => {
  const rule = { ...defaultRule, excludeDates: ["2027-02-29"] }
  const { status, stdout, stderr } = preview(t, "2027-01-01T01:00:00Z", { models: { "lab/primary": rule } })
  assert.equal(status, 1)
  assert.equal(stdout, "")
  assert.match(stderr, /excludeDates/)
  assert.doesNotMatch(stderr, /unknown option|lab\/first/i)
})
