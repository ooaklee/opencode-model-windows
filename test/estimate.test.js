import assert from "node:assert/strict"
import test from "node:test"
import { compileStatistics, estimate, formatStatistics } from "../src/estimate.js"
import { parseRef } from "../src/router.js"

const primary = parseRef("lab/family/primary#high")
const backup = parseRef("other/backup#low")
const tokens = { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const rates = { "lab/family/primary": { input: 2 }, "other/backup": { input: 1 } }
const config = compileStatistics({ enabled: true, rates })
const record = {
  day: "2026-09-01", preferred: "lab/family/primary#high", serving: "other/backup#low",
  currency: config.currency, source: config.source,
}

test("collection requires explicit opt-in and prices are optional", () => {
  assert.deepEqual(compileStatistics(), { enabled: false })
  assert.deepEqual(compileStatistics({ enabled: false }), {
    enabled: false, currency: "USD", source: "Configured rates", rates: {},
  })
  const options = compileStatistics({ enabled: true, currency: "GBP", source: "  September tariff  " })
  assert.deepEqual(options, { enabled: true, currency: "GBP", source: "September tariff", rates: {} })
  assert.deepEqual(estimate(options, primary, backup, tokens), { missing: "prices" })
})

test("statistics reject malformed options, unknown fields, blank labels and variant-specific prices", () => {
  for (const option of [false, null, [], {}, { enabled: "true" }, { enabled: false, extra: true }]) {
    assert.throws(() => compileStatistics(option), /statistics/)
  }
  for (const currency of ["usd", "US", "EU1", "USDD", null, ["USD"]]) {
    assert.throws(() => compileStatistics({ enabled: true, currency }), /currency/)
  }
  for (const source of [1, null, " ", "ab\ncd", "\x1b[1m", "x".repeat(81)]) {
    assert.throws(() => compileStatistics({ enabled: true, source }), /source/)
  }
  for (const rates of [null, [], "USD", { "bad": {} }, { "lab/test#high": {} }, { "lab/test": [] },
    { "lab/test": { cached: 2 } }]) {
    assert.throws(() => compileStatistics({ enabled: true, rates }), /rates|provider\/model/)
  }
  for (const output of [null, "0", -1, NaN, Infinity, false]) {
    assert.throws(() => compileStatistics({ enabled: true, rates: { "lab/test": { output } } }), /output/)
  }
})

test("one thousand uncached tokens show savings or extra cost at the two model rates", () => {
  const savings = estimate(config, primary, backup, tokens)
  const extra = estimate(config, backup, primary, tokens)
  assert.deepEqual(savings, { difference: 0.001 })
  assert.deepEqual(extra, { difference: -0.001 })
  assert.match(formatStatistics([{ ...record, ...savings }], "today"), /Estimated savings: USD 0\.001$/m)
  assert.match(formatStatistics([{ ...record, ...extra }], "today"), /Estimated extra cost: USD 0\.001$/m)
})

test("bill each observed category separately, ignoring total and permitting explicit zero rates", () => {
  const plan = compileStatistics({ enabled: true, rates: {
    "lab/family/primary": { input: 2, output: 0, reasoning: 4, cacheRead: 0.25, cacheWrite: 6 },
    "other/backup": { input: 1, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 1 },
  } })
  const usage = { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 }, total: 150 }
  const { difference } = estimate(plan, primary, backup, usage)
  assert.ok(Math.abs(difference - (10 - 60 + 120 + 10 + 250) / 1_000_000) < 1e-15)
  for (const model of Object.keys(plan.rates)) {
    for (const category of Object.keys(plan.rates[model])) {
      const partial = structuredClone(plan)
      delete partial.rates[model][category]
      assert.deepEqual(estimate(partial, primary, backup, usage), { missing: "prices" })
    }
  }
})

test("missing, incomplete, invalid or all-zero usage takes precedence over missing prices", () => {
  const noRates = compileStatistics({ enabled: true })
  for (const usage of [undefined, null, {}, { input: 1000 }, { ...tokens, input: 0 }, { ...tokens, cache: { read: 0 } },
    { ...tokens, output: -1 }, { ...tokens, reasoning: null }, { ...tokens, input: "1000" },
    { ...tokens, input: NaN }, { ...tokens, output: 1.1 }, { ...tokens, reasoning: 2 ** 53 }]) {
    assert.deepEqual(estimate(noRates, primary, backup, usage), { missing: "usage" })
  }
})

test("coverage counts all confirmed substitutions and prices only those with complete data", () => {
  const report = formatStatistics([
    { ...record, difference: 0.003 }, { ...record, missing: "usage" }, { ...record, difference: -0.001 },
    { ...record, serving: "other/free", missing: "prices" },
  ], "7d")
  assert.match(report, /^Confirmed substitutions: 4 \(last 7 days, UTC\)/)
  assert.match(report, /^Coverage: 2\/4 · Missing usage: 1 · Missing prices: 1$/m)
  assert.match(report, /^Total: 2\/4 covered · Estimated savings: USD 0\.002$/m)
  assert.match(report, /primary#high -> other\/backup#low: 2\/3 covered · Estimated savings: USD 0\.002\n  Missing usage: 1/)
  assert.match(report, /primary#high -> other\/free: 0\/1 covered · No estimate available\n  Missing usage: 0 · Missing prices: 1/)
  assert.match(report, /both models use the same tokens/)
})

test("the same model pair has separate totals for each currency and rate source", () => {
  const report = formatStatistics([
    { ...record, difference: 0.0000001 },
    { ...record, difference: 0, source: "New tariff" },
    { ...record, currency: "GBP", difference: -1 },
  ], "30d")
  assert.match(report, /last 30 days/)
  assert.match(report, /USD · Configured rates\nTotal: 1\/1 covered · Estimated savings: USD 0\.0000001$/m)
  assert.match(report, /USD · New tariff\nTotal: 1\/1 covered · Estimated difference: USD 0$/m)
  assert.match(report, /GBP · Configured rates\nTotal: 1\/1 covered · Estimated extra cost: GBP 1$/m)
  assert.equal(report.match(/primary#high -> other\/backup#low/g).length, 3)
})

test("empty and unpriced periods do not report zero savings", () => {
  assert.equal(formatStatistics([], "all"), "Confirmed substitutions: 0 (all time, UTC)")
  const report = formatStatistics([{ ...record, missing: "usage" }], "today")
  assert.match(report, /Coverage: 0\/1/)
  assert.match(report, /No estimate available/)
  assert.doesNotMatch(report, /USD 0/)
})

test("balanced prices and offsetting records do not display rounding noise as a cost", () => {
  const balanced = compileStatistics({ enabled: true, rates: {
    "lab/family/primary": { input: 0.3, output: 0.1 },
    "other/backup": { input: 0.2, output: 0.2 },
  } })
  assert.deepEqual(estimate(balanced, primary, backup, { ...tokens, output: 1000 }), { difference: 0 })
  const report = formatStatistics([0.1, 0.2, -0.3].map(difference => ({ ...record, difference })), "all")
  assert.match(report, /Estimated difference: USD 0$/m)
  assert.doesNotMatch(report, /extra cost|savings/)
})
