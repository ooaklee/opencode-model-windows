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

function preview(t, at, { duplicate, rule = defaultRule } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "model-windows-preview-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "opencode.jsonc")
  writeFileSync(file, `{
  "plugins": [
    { "package": "unrelated", "options": { "models": { "lab/primary": "private-value" } } },
    { "package": "@ooaklee/opencode-model-windows", "options": { "models": {
    "lab/primary": ${JSON.stringify(rule)},
    // "lab/primary" inside a comment is not a key.
      ${duplicate ? `"${duplicate}": ${JSON.stringify({ ...rule, fallback: "lab/second" })},` : ""}
    } } },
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

for (const duplicate of ["lab/primary", "lab\\u002fprimary"]) {
  test(`preview reports both locations of a duplicate model key (${duplicate})`, t => {
    const { status, stdout, stderr } = preview(t, "2026-03-02T01:00:00Z", { duplicate })
    assert.equal(status, 1)
    assert.equal(stdout, "")
    assert.match(stderr, /duplicate/i)
    assert.match(stderr, /lab\/primary/)
    assert.match(stderr, /\b5:5\b/)
    assert.match(stderr, /\b7:7\b/)
    assert.doesNotMatch(stderr, /lab\/(first|second)/)
  })
}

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
    const { status, stdout, stderr } = preview(t, at, { rule })
    assert.equal(status, 0, stderr)
    assert.deepEqual(stdout.trimEnd().split("\n").slice(1), [current, `  Next change: ${next} -> ${target}`])
    assert.deepEqual(router.route(source, new Date(next)).target, parseRef(target))
  }
})

test("preview rejects an impossible exclusion before showing any routes", t => {
  const rule = { ...defaultRule, excludeDates: ["2027-02-29"] }
  const { status, stdout, stderr } = preview(t, "2027-01-01T01:00:00Z", { rule })
  assert.equal(status, 1)
  assert.equal(stdout, "")
  assert.match(stderr, /excludeDates/)
  assert.doesNotMatch(stderr, /unknown option|lab\/first/i)
})
