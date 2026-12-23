import { key, parseRef } from "./model.js"
import { fields } from "./schedule.js"

const categories = ["input", "output", "reasoning", "cacheRead", "cacheWrite"]

export function compileStatistics(raw) {
  if (raw === undefined) return { enabled: false }
  fields(raw, ["enabled", "currency", "source", "rates"], "statistics")
  const { enabled, currency = "USD", source = "Configured rates", rates = {} } = raw
  if (typeof enabled !== "boolean") throw new Error("statistics.enabled must be boolean")
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error("statistics.currency must be a three-letter uppercase currency code")
  }
  if (typeof source !== "string" || !source.trim() || source.trim().length > 80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(source)) {
    throw new Error("statistics.source must be a single-line label of 1 to 80 characters")
  }
  if (!rates || typeof rates !== "object" || Array.isArray(rates)) throw new Error("statistics.rates must be an object")
  const prices = {}
  for (const [name, values] of Object.entries(rates)) {
    if (parseRef(name).variant) throw new Error("Use a statistics.rates model key without a variant")
    fields(values, categories, "statistics.rates." + name)
    for (const [category, price] of Object.entries(values)) {
      if (!Number.isFinite(price) || price < 0) {
        throw new Error(`statistics.rates.${name}.${category} must be a finite non-negative number`)
      }
    }
    prices[name] = { ...values }
  }
  return { enabled, currency, source: source.trim(), rates: prices }
}

// Opposing differences can cancel to a tiny floating-point residue.
// Scale the tolerance to the terms so genuinely small prices remain visible.
function total(values) {
  let sum = 0
  let scale = 0
  let correction = 0
  for (const value of values) {
    const adjusted = value - correction
    const next = sum + adjusted
    correction = (next - sum) - adjusted
    sum = next
    scale += Math.abs(value)
  }
  return Number.isFinite(scale) && Math.abs(sum) <= 4 * Number.EPSILON * scale ? 0 : sum
}

export function estimate(config, preferred, serving, tokens) {
  // OpenCode reports uncached input, visible output, reasoning and cache tokens separately.
  const counts = {
    input: tokens?.input, output: tokens?.output, reasoning: tokens?.reasoning,
    cacheRead: tokens?.cache?.read, cacheWrite: tokens?.cache?.write,
  }
  const usage = Object.values(counts)
  if (usage.some(n => !Number.isSafeInteger(n) || n < 0) || !usage.some(n => n > 0)) {
    return { missing: "usage" }
  }
  const before = config.rates?.[key(preferred)]
  const after = config.rates?.[key(serving)]
  const differences = []
  for (const [category, count] of Object.entries(counts)) {
    if (!count) continue
    if (before?.[category] === undefined || after?.[category] === undefined) return { missing: "prices" }
    differences.push(count / 1_000_000 * (before[category] - after[category]))
  }
  const difference = total(differences)
  return Number.isFinite(difference) ? { difference } : { missing: "prices" }
}

const periods = { today: "today", "7d": "last 7 days", "30d": "last 30 days", all: "all time" }
const amount = new Intl.NumberFormat("en-GB", { maximumSignificantDigits: 10, useGrouping: false })

function counts(records) {
  const usage = records.filter(r => r.missing === "usage").length
  const prices = records.filter(r => r.missing === "prices").length
  const coverage = `${records.length - usage - prices}/${records.length}`
  const missing = `Missing usage: ${usage} · Missing prices: ${prices}`
  return { coverage, missing }
}

// Only add differences with the same currency and rate source.
function subtotal(records) {
  const priced = records.filter(r => !r.missing)
  const difference = total(priced.map(r => r.difference))
  const coverage = `${priced.length}/${records.length} covered · `
  if (!priced.length || !Number.isFinite(difference)) return coverage + "No estimate available"
  const label = difference > 0 ? "Estimated savings" : difference < 0 ? "Estimated extra cost" : "Estimated difference"
  return coverage + `${label}: ${records[0].currency} ${amount.format(Math.abs(difference))}`
}

export function formatStatistics(records, period) {
  const lines = [`Confirmed substitutions: ${records.length} (${periods[period]}, UTC)`]
  if (!records.length) return lines[0]
  const { coverage, missing } = counts(records)
  lines.push(`Coverage: ${coverage} · ${missing}`)
  for (const group of Map.groupBy(records, r => JSON.stringify([r.currency, r.source])).values()) {
    const { currency, source } = group[0]
    lines.push("", `Rates: ${currency} · ${source}`, `Total: ${subtotal(group)}`)
    for (const [pair, entries] of Map.groupBy(group, r => r.preferred + " -> " + r.serving)) {
      lines.push(`${pair}: ${subtotal(entries)}`)
      if (entries.some(r => r.missing)) lines.push("  " + counts(entries).missing)
    }
  }
  lines.push("", "Estimates assume both models use the same tokens. Output length, caching and agreed rates can change the bill.")
  return lines.join("\n")
}
