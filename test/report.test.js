import assert from "node:assert/strict"
import test from "node:test"
import { formatStats } from "../src/report.js"

// Mirrors the snapshots returned by createHistory(ctx).read() in src/history.js.
// Each row is one observed primary assistant step in the seven-day UTC period.
const period = { from: "2026-12-24", to: "2026-12-30" }
const peak = { preferred: "lab/primary", timezone: "UTC", schedule: "peak", window: "06:00–10:00" }
const started = Date.parse("2026-12-29T07:30:00Z")
let sequence = 0

function snapshot(rows, extra = {}) {
  return { enabled: true, ...period, rows, incomplete: false, unavailable: false, ...extra }
}

// A row exactly as outcome() projects it: served rows carry the confirmed
// model, scheduled is true only for a verified scheduled substitution.
function step(group, outcome, serving, scheduled = false) {
  return {
    id: (++sequence).toString(16).padStart(64, "0"),
    workspace: "a".repeat(64), started: started + sequence * 1000, ...group, outcome, scheduled,
    ...(serving && { serving }),
  }
}

const served = (group, serving, scheduled = false) => step(group, "served", serving, scheduled)
const fallback = (group, serving) => served(group, serving, true)
const preferred = group => served(group, group.preferred)
const failed = group => step(group, "failed")
const pending = group => step(group, "pending")
const unknown = group => step(group, "unknown")

function repeat(count, make) {
  return Array.from({ length: count }, () => make())
}

// #15 requires exact shares for 38/100, 3/12 and 50/100. Those fixtures use
// whole percentages, so matching "n/m" plus the share on the same line is
// enough without pinning how other ratios are rounded.
function line(text, label, count, total, share) {
  const ratio = count + "/" + total
  const found = text.split("\n").filter(l => label.test(l) && l.includes(ratio) &&
    (share === undefined || l.includes("(" + share + "%)")))
  assert.equal(found.length, 1, `expected one line with ${label} and ${ratio} in:\n${text}`)
  return found[0]
}

// A rule line names its schedule, window, zone and weekdays together, so a
// group is identified by what was recorded at step start. The preferred model
// is the line directly above it, never merged into another group's rule.
function heading(text, preferred, ...identifiers) {
  const lines = text.split("\n")
  const found = lines.flatMap((l, i) =>
    identifiers.every(id => l.includes(id)) && lines[i - 1]?.includes(preferred) ? [i] : [])
  assert.equal(found.length, 1, `expected one rule line with ${identifiers.join(" ")} under ${preferred} in:\n${text}`)
  return lines[found[0]]
}

test("formatStats returns multiline text without hashed identifiers or workspace keys", () => {
  const text = formatStats(snapshot([preferred(peak), fallback(peak, "lab/fast")]))
  assert.equal(typeof text, "string")
  assert.ok(text.trim().length > 0)
  assert.ok(text.split("\n").length >= 3)
  assert.doesNotMatch(text, /a{64}|workspace|[0-9a-f]{40}/)
})

test("#15: 60 preferred, 25 + 10 + 3 scheduled substitutions and 2 unknown show 38/100 (38%)", () => {
  const rows = [
    ...repeat(60, () => preferred(peak)),
    ...repeat(25, () => fallback(peak, "lab/fast")),
    ...repeat(10, () => fallback(peak, "lab/backup")),
    ...repeat(3, () => fallback(peak, "lab/third")),
    ...repeat(2, () => unknown(peak)),
  ]
  const text = formatStats(snapshot(rows))
  line(text, /lab\/primary/, 60, 100, 60)
  line(text, /lab\/fast/, 25, 100, 25)
  line(text, /lab\/backup/, 10, 100, 10)
  line(text, /lab\/third/, 3, 100, 3)
  line(text, /Unknown/, 2, 100, 2)
  // The subtotal is a share of total workload, never an extra row in the total.
  line(text, /Scheduled fallback/i, 38, 100, 38)
  assert.doesNotMatch(text, /138/)
  heading(text, "lab/primary", "peak", "06:00–10:00", "UTC")
})

test("#15: 8 preferred, 3 substitutions and 1 unknown show 3/12 (25%)", () => {
  const rows = [
    ...repeat(8, () => preferred(peak)),
    ...repeat(3, () => fallback(peak, "lab/fast")),
    unknown(peak),
  ]
  const text = formatStats(snapshot(rows))
  line(text, /lab\/primary/, 8, 12)
  line(text, /lab\/fast/, 3, 12, 25)
  line(text, /Unknown/, 1, 12)
  line(text, /Scheduled fallback/i, 3, 12, 25)
})

test("#15: 1/2 and 50/100 both display 50% with their raw counts", () => {
  const small = formatStats(snapshot([preferred(peak), fallback(peak, "lab/fast")]))
  line(small, /lab\/fast/, 1, 2, 50)
  line(small, /Scheduled fallback/i, 1, 2, 50)
  const large = formatStats(snapshot([
    ...repeat(50, () => preferred(peak)), ...repeat(50, () => fallback(peak, "lab/fast")),
  ]))
  line(large, /lab\/fast/, 50, 100, 50)
  line(large, /Scheduled fallback/i, 50, 100, 50)
  assert.notEqual(small, large)
})

test("one scheduled fallback, one Failed, one Pending and one Unknown show 1/4 (25%)", () => {
  const text = formatStats(snapshot([
    fallback(peak, "lab/fast"), failed(peak), pending(peak), unknown(peak),
  ]))
  line(text, /lab\/fast/, 1, 4, 25)
  line(text, /Failed/, 1, 4, 25)
  line(text, /Pending/, 1, 4, 25)
  line(text, /Unknown/, 1, 4, 25)
  line(text, /Scheduled fallback/i, 1, 4, 25)
})

test("every step lands in exactly one outcome row over the group total", () => {
  const rows = [
    ...repeat(5, () => preferred(peak)),
    ...repeat(2, () => fallback(peak, "lab/fast")),
    served(peak, "lab/backup"),
    ...repeat(2, () => failed(peak)),
    pending(peak),
    unknown(peak),
  ]
  const text = formatStats(snapshot(rows))
  for (const [label, count] of [
    [/lab\/primary/, 5], [/lab\/fast/, 2], [/lab\/backup/, 1], [/Failed/, 2], [/Pending/, 1], [/Unknown/, 1],
  ]) line(text, label, count, 12)
})

test("a known serving model without a verified scheduled decision counts in its row only", () => {
  // A manual selection or a carried-over pin is insufficient evidence.
  const text = formatStats(snapshot([
    preferred(peak),
    served(peak, "lab/fast"),
    served(peak, "lab/backup"),
    fallback(peak, "lab/third"),
  ]))
  line(text, /lab\/fast/, 1, 4, 25)
  line(text, /lab\/backup/, 1, 4, 25)
  line(text, /lab\/third/, 1, 4, 25)
  line(text, /Scheduled fallback/i, 1, 4, 25)
  assert.doesNotMatch(text, /3\/4/)
})

test("a late completion replaces Pending without increasing the denominator", () => {
  const before = formatStats(snapshot([
    preferred(peak), fallback(peak, "lab/fast"), pending(peak), pending(peak),
  ]))
  line(before, /Pending/, 2, 4, 50)
  line(before, /Scheduled fallback/i, 1, 4, 25)
  // The same two steps settle: one as a confirmed substitution, one unknown.
  const after = formatStats(snapshot([
    preferred(peak), fallback(peak, "lab/fast"), fallback(peak, "lab/fast"), unknown(peak),
  ]))
  line(after, /lab\/fast/, 2, 4, 50)
  line(after, /Unknown/, 1, 4, 25)
  line(after, /Scheduled fallback/i, 2, 4, 50)
  assert.doesNotMatch(after, /Pending/)
})

test("identical model IDs under different providers stay distinct", () => {
  const other = { ...peak, preferred: "team/primary" }
  const text = formatStats(snapshot([
    preferred(peak), fallback(peak, "lab/fast"),
    preferred(other), fallback(other, "lab/fast"),
  ]))
  assert.equal(text.split("Preferred: lab/primary").length, 2)
  assert.equal(text.split("Preferred: team/primary").length, 2)
  // The same fallback model is credited once under each original preference.
  assert.equal(text.split("\n").filter(l => /lab\/fast/.test(l) && l.includes("1/2 (50%)")).length, 2)
  assert.equal(text.split("\n").filter(l => /Scheduled fallback/.test(l) && l.includes("1/2 (50%)")).length, 2)
})

test("different preferred models in the same schedule are separate groups", () => {
  const second = { ...peak, preferred: "lab/secondary" }
  const text = formatStats(snapshot([
    preferred(peak), fallback(peak, "lab/fast"),
    preferred(second), preferred(second), fallback(second, "lab/third"),
  ]))
  assert.equal(text.split("Preferred: lab/primary\n").length, 2)
  assert.equal(text.split("Preferred: lab/secondary\n").length, 2)
  line(text, /lab\/primary/, 1, 2, 50)
  line(text, /lab\/fast/, 1, 2, 50)
  line(text, /lab\/secondary/, 2, 3)
  line(text, /lab\/third/, 1, 3)
})

test("named schedules and inline windows form separate groups", () => {
  const inline = { preferred: "lab/primary", timezone: "UTC", window: "06:00–10:00" }
  const text = formatStats(snapshot([
    preferred(peak), fallback(peak, "lab/fast"), preferred(inline), fallback(inline, "lab/backup"),
  ]))
  // Named and inline rules with identical hours must never merge.
  const lines = text.split("\n")
  assert.equal(lines.filter(l => /^Schedule: peak/.test(l)).length, 1)
  assert.equal(lines.filter(l => /^Inline/.test(l)).length, 1)
  line(text, /lab\/fast/, 1, 2, 50)
  line(text, /lab\/backup/, 1, 2, 50)
})

test("windows with the same hours in different time zones are separate groups", () => {
  const tokyo = { preferred: "lab/primary", timezone: "Asia/Tokyo", schedule: "peak", window: "15:00–17:00" }
  const london = { ...tokyo, timezone: "Europe/London" }
  const text = formatStats(snapshot([
    preferred(tokyo), fallback(tokyo, "lab/fast"),
    preferred(london), preferred(london), fallback(london, "lab/third"),
  ]))
  heading(text, "lab/primary", "Asia/Tokyo", "15:00–17:00")
  heading(text, "lab/primary", "Europe/London", "15:00–17:00")
  line(text, /lab\/fast/, 1, 2, 50)
  line(text, /lab\/third/, 1, 3)
})

test("different weekday windows in one schedule are separate groups", () => {
  const weekday = { preferred: "lab/primary", timezone: "UTC", schedule: "shift", window: "06:00–10:00", days: ["mon", "tue", "wed", "thu", "fri"] }
  const weekend = { ...weekday, days: ["sat", "sun"] }
  const text = formatStats(snapshot([
    preferred(weekday), fallback(weekday, "lab/fast"),
    preferred(weekend), fallback(weekend, "lab/fast"), fallback(weekend, "lab/backup"),
  ]))
  heading(text, "lab/primary", "shift", "06:00–10:00", "mon")
  heading(text, "lab/primary", "shift", "06:00–10:00", "sat")
  assert.equal(text.split("\n").filter(l => /lab\/fast/.test(l) && l.includes("1/2 (50%)")).length, 1)
  assert.equal(text.split("\n").filter(l => /lab\/fast/.test(l) && l.includes("1/3 (")).length, 1)
  line(text, /lab\/backup/, 1, 3)
})

test("excluded dates and steps outside the window are distinct groups, including allow mode", () => {
  // An excluded date inside window hours shares every field with an ordinary
  // in-window step except `excluded`, so merging them must be detectable.
  const inWindow = { preferred: "lab/primary", timezone: "UTC", schedule: "peak", window: "06:00–10:00" }
  const excluded = { ...inWindow, excluded: true }
  const outside = { preferred: "lab/primary", timezone: "UTC", schedule: "peak" }
  const allowOutside = { ...outside, mode: "allow" }
  const text = formatStats(snapshot([
    preferred(inWindow), preferred(inWindow), fallback(inWindow, "lab/fast"),
    preferred(excluded), fallback(excluded, "lab/backup"),
    preferred(outside), preferred(outside), preferred(outside), fallback(outside, "lab/backup"),
    preferred(allowOutside), fallback(allowOutside, "lab/third"),
  ]))
  assert.equal(text.split("Preferred: lab/primary").length, 5)
  heading(text, "lab/primary", "Schedule: peak · 06:00–10:00 UTC")
  heading(text, "lab/primary", "peak", "Excluded date")
  heading(text, "lab/primary", "peak", "Outside window", "allow")
  // The plain outside-window rule carries neither an exclusion nor allow mode.
  assert.equal(text.split("\n").filter(l => /^Schedule: peak · Outside window UTC$/.test(l)).length, 1)
  line(text, /lab\/fast/, 1, 3)
  // lab/backup appears once per excluded and outside group with different totals.
  assert.equal(text.split("\n").filter(l => /lab\/backup/.test(l) && l.includes("1/2 (50%)")).length, 1)
  assert.equal(text.split("\n").filter(l => /lab\/backup/.test(l) && l.includes("1/4 (25%)")).length, 1)
  line(text, /lab\/third/, 1, 2, 50)
  assert.equal(text.split("\n").filter(l => /Scheduled fallback/.test(l) && l.includes("1/2 (50%)")).length, 2)
  assert.equal(text.split("\n").filter(l => /Scheduled fallback/.test(l) && l.includes("1/4 (25%)")).length, 1)
})

test("only a served step with a confirmed different model can count as a scheduled fallback", () => {
  // history.js never emits these combinations today, but the report must not
  // credit a flag on its own: a pending, failed, unknown or preferred-served
  // step with scheduled: true is not evidence of a substitution.
  const text = formatStats(snapshot([
    { ...pending(peak), scheduled: true },
    { ...failed(peak), scheduled: true },
    { ...unknown(peak), scheduled: true },
    served(peak, "lab/primary", true),
    fallback(peak, "lab/fast"),
  ]))
  line(text, /Pending/, 1, 5, 20)
  line(text, /Failed/, 1, 5, 20)
  line(text, /Unknown/, 1, 5, 20)
  line(text, /lab\/primary/, 1, 5, 20)
  line(text, /lab\/fast/, 1, 5, 20)
  line(text, /Scheduled fallback/i, 1, 5, 20)
})

test("overnight windows keep their configured hours", () => {
  const night = { preferred: "lab/primary", timezone: "UTC", schedule: "night", window: "22:00–02:00" }
  const text = formatStats(snapshot([preferred(night), fallback(night, "lab/fast")]))
  heading(text, "lab/primary", "night", "22:00–02:00")
  line(text, /lab\/fast/, 1, 2, 50)
})

test("the report states the seven-day UTC period", () => {
  const text = formatStats(snapshot([preferred(peak)]))
  assert.match(text, /2026-12-24/)
  assert.match(text, /2026-12-30/)
})

test("groups appear in a stable order regardless of row order", () => {
  const second = { ...peak, preferred: "lab/secondary" }
  const rows = [preferred(peak), preferred(second), fallback(peak, "lab/fast")]
  const forward = formatStats(snapshot(rows))
  const backward = formatStats(snapshot([...rows].reverse()))
  assert.equal(forward, backward)
})

test("disabled collection is stated explicitly and shows retained history", () => {
  const text = formatStats(snapshot([preferred(peak), fallback(peak, "lab/fast")], { enabled: false }))
  assert.match(text, /disabled/i)
  assert.match(text, /2026-12-24/)
  line(text, /Scheduled fallback/i, 1, 2, 50)
})

test("disabled collection with no observations never implies zero fallback usage", () => {
  const text = formatStats(snapshot([], { enabled: false }))
  assert.match(text, /disabled/i)
  assert.match(text, /no observations/i)
  assert.doesNotMatch(text, /0\/0|0%|NaN|undefined/)
})

test("no observations says so instead of showing 0% or 0/0", () => {
  const text = formatStats(snapshot([]))
  assert.match(text, /no observations/i)
  assert.doesNotMatch(text, /0\/0|0%|NaN|undefined/)
  assert.doesNotMatch(text, /Scheduled fallback/)
})

test("missing evidence with no usable rows is distinct from an empty period", () => {
  const text = formatStats(snapshot([], { incomplete: true }))
  assert.match(text, /incomplete coverage/i)
  assert.match(text, /no usable observations/i)
  assert.doesNotMatch(text, /no observations|Scheduled fallback|%|0\/0/i)
})

test("partial coverage is flagged and keeps the observed counts", () => {
  const text = formatStats(snapshot([preferred(peak), fallback(peak, "lab/fast")], { incomplete: true }))
  assert.match(text, /incomplete/i)
  line(text, /lab\/fast/, 1, 2, 50)
  line(text, /Scheduled fallback/i, 1, 2, 50)
})

test("unavailable history reports no totals even if rows are present", () => {
  const text = formatStats({ ...snapshot([fallback(peak, "lab/fast")]), unavailable: true })
  assert.match(text, /unavailable/i)
  assert.doesNotMatch(text, /\d+\/\d+|NaN|undefined|no observations/i)
})

test("snapshots without rows are treated as no observations when history is available", () => {
  const text = formatStats({ enabled: true, ...period, unavailable: false, incomplete: false })
  assert.match(text, /no observations/i)
  assert.doesNotMatch(text, /NaN|undefined/)
})

test("shares round consistently and stay within the group total", () => {
  const text = formatStats(snapshot([
    ...repeat(2, () => preferred(peak)),
    ...repeat(2, () => fallback(peak, "lab/fast")),
    unknown(peak),
  ]))
  line(text, /lab\/primary/, 2, 5, 40)
  line(text, /lab\/fast/, 2, 5, 40)
  line(text, /Unknown/, 1, 5, 20)
  line(text, /Scheduled fallback/i, 2, 5, 40)
})

test("a group with only preferred steps reports no scheduled fallback usage", () => {
  const text = formatStats(snapshot([preferred(peak), preferred(peak)]))
  line(text, /lab\/primary/, 2, 2, 100)
  line(text, /Scheduled fallback/i, 0, 2, 0)
  assert.doesNotMatch(text, /Unknown|Failed|Pending/)
})

test("tiny shares never round to a misleading 0% or 100%", () => {
  const text = formatStats(snapshot([
    ...repeat(2999, () => preferred(peak)), fallback(peak, "lab/fast"),
  ]))
  line(text, /lab\/fast/, 1, 3000, "<0.1")
  line(text, /lab\/primary/, 2999, 3000, ">99.9")
})
