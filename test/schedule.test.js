import test from "node:test"
import assert from "node:assert/strict"

import { compileSchedule } from "../src/schedule.js"
import { createRouter, parseRef } from "../src/router.js"

// Fixed UTC instants (Date.UTC, months are 0-based).
const at = (y, m, d, h = 0, min = 0, s = 0, ms = 0) => new Date(Date.UTC(y, m - 1, d, h, min, s, ms))

test("status describes a named overnight window and the local date that interrupts it", () => {
  const router = createRouter({
    schedules: { night: {
      timezone: "Asia/Shanghai", excludeDates: ["2027-01-01"],
      windows: [{ days: ["thu", "fri"], start: "22:00", end: "04:00" }],
    } },
    models: { "lab/primary": { schedule: "night", fallback: "lab/backup#low" } },
  })
  const source = parseRef("lab/primary#high")
  const before = at(2026, 12, 31, 15, 59, 59, 999)
  const midnight = at(2026, 12, 31, 16)
  assert.deepEqual(router.describe(source, before), {
    name: "night", timezone: "Asia/Shanghai", local: "2026-12-31 23:59", window: "22:00–04:00", excluded: false,
  })
  assert.deepEqual(router.nextChange(source, before), { at: midnight, target: source })
  assert.deepEqual(router.describe(source, midnight), {
    name: "night", timezone: "Asia/Shanghai", local: "2027-01-01 00:00", window: undefined, excluded: true,
  })
  const resume = at(2027, 1, 1, 16)
  assert.deepEqual(router.nextChange(source, midnight), { at: resume, target: parseRef("lab/backup#low") })
  assert.equal(router.describe(source, resume).window, "22:00–04:00")
})

test("status distinguishes an inactive inline rule, a missing rule and no upcoming change", () => {
  const router = createRouter({ models: {
    "lab/primary": { windows: [{ start: "06:00", end: "10:00" }], fallback: "lab/backup" },
    "lab/backup": { windows: [{ start: "00:00", end: "00:00" }], fallback: "lab/other#high" },
  } })
  const source = parseRef("lab/primary")
  const date = at(2027, 1, 8, 5, 59)
  assert.deepEqual(router.describe(source, date), {
    name: undefined, timezone: "UTC", local: "2027-01-08 05:59", window: undefined, excluded: false,
  })
  assert.deepEqual(router.nextChange(source, date), { at: at(2027, 1, 8, 6), target: parseRef("lab/other#high") })
  assert.equal(router.nextChange(source, date, "title"), undefined)
  assert.equal(router.describe(parseRef("lab/other"), date), undefined)
  assert.equal(router.nextChange(parseRef("lab/backup"), date), undefined)
})

// Reference calendar dates (all Wed Jun 10 2026 unless noted):
// 2026-06-10 Wed, 2026-06-11 Thu, 2026-06-12 Fri, 2026-06-13 Sat,
// 2026-06-14 Sun, 2026-06-15 Mon, 2026-06-16 Tue.

// A rule error may surface at compile time or on first invocation; accept either.
function expectRuleError(rule) {
  let threw = false
  try {
    const fn = compileSchedule(rule)
    fn(at(2026, 6, 10, 12))
  } catch {
    threw = true
  }
  return threw
}

test("defaults: block mode, UTC timezone, every day", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "09:00", end: "17:00" }],
  })
  // Inside the window -> blocked (block mode means windows are unavailable).
  assert.equal(isAvailable(at(2026, 6, 10, 12)), false)
  // Outside the window -> available, on any weekday.
  assert.equal(isAvailable(at(2026, 6, 10, 8)), true)
  assert.equal(isAvailable(at(2026, 6, 13, 23)), true)
  assert.equal(isAvailable(at(2026, 6, 14, 3)), true)
})

test("default timezone is UTC, not the host zone", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "22:00", end: "02:00" }],
  })
  // 23:30 UTC is inside the window.
  assert.equal(isAvailable(at(2026, 6, 10, 23, 30)), false)
  // The same instant is 08:30 next day in Asia/Tokyo (UTC+9) and must not match
  // when the rule explicitly uses that zone, proving default is UTC.
  const tokyo = compileSchedule({
    windows: [{ start: "22:00", end: "02:00" }],
    timezone: "Asia/Tokyo",
  })
  assert.equal(tokyo(at(2026, 6, 10, 23, 30)), true)
})

test("half-open [start, end): boundary minutes and seconds", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "09:00", end: "17:00" }],
  })
  assert.equal(isAvailable(at(2026, 6, 10, 8, 59, 59, 999)), true)
  assert.equal(isAvailable(at(2026, 6, 10, 9, 0, 0, 0)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 16, 59, 59, 999)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 17, 0, 0, 0)), true)
})

test("days filter restricts windows to listed weekdays", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "09:00", end: "17:00", days: ["mon", "tue"] }],
  })
  // Monday and Tuesday inside window -> blocked.
  assert.equal(isAvailable(at(2026, 6, 15, 12)), false)
  assert.equal(isAvailable(at(2026, 6, 16, 12)), false)
  // Wednesday same time -> available.
  assert.equal(isAvailable(at(2026, 6, 10, 12)), true)
})

test("overnight window wraps midnight within one day", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "22:00", end: "02:00" }],
  })
  assert.equal(isAvailable(at(2026, 6, 10, 23)), false)
  assert.equal(isAvailable(at(2026, 6, 11, 1, 30)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 21, 59, 59, 999)), true)
  assert.equal(isAvailable(at(2026, 6, 11, 2, 0, 0, 0)), true)
  assert.equal(isAvailable(at(2026, 6, 11, 12)), true)
})

test("overnight wrapped tail belongs to the previous day for days filtering", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "22:00", end: "02:00", days: ["fri"] }],
  })
  // Friday late evening: matched.
  assert.equal(isAvailable(at(2026, 6, 12, 23)), false)
  // Saturday 01:00 is Friday's wrapped tail: matched.
  assert.equal(isAvailable(at(2026, 6, 13, 1)), false)
  // Friday 01:00 is Thursday's tail: not matched.
  assert.equal(isAvailable(at(2026, 6, 12, 1)), true)
  // Thursday 23:00: Thursday is not listed.
  assert.equal(isAvailable(at(2026, 6, 11, 23)), true)
})

test("equal start and end denote the whole local day", () => {
  const isAvailable = compileSchedule({
    windows: [{ start: "00:00", end: "00:00", days: ["sat"] }],
  })
  // All of Saturday is inside the window -> blocked in block mode.
  assert.equal(isAvailable(at(2026, 6, 13, 0, 0, 0, 0)), false)
  assert.equal(isAvailable(at(2026, 6, 13, 12)), false)
  assert.equal(isAvailable(at(2026, 6, 13, 23, 59, 59, 999)), false)
  // Sunday 00:00 and Friday 23:59:59.999 are outside.
  assert.equal(isAvailable(at(2026, 6, 14, 0, 0, 0, 0)), true)
  assert.equal(isAvailable(at(2026, 6, 12, 23, 59, 59, 999)), true)
})

test("allow mode: only inside windows is available", () => {
  const isAvailable = compileSchedule({
    mode: "allow",
    windows: [{ start: "09:00", end: "17:00" }],
  })
  assert.equal(isAvailable(at(2026, 6, 10, 12)), true)
  assert.equal(isAvailable(at(2026, 6, 10, 8, 59, 59, 999)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 17)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 21)), false)
})

test("multiple windows: any match wins", () => {
  const isAvailable = compileSchedule({
    windows: [
      { start: "08:00", end: "10:00" },
      { start: "12:00", end: "14:00" },
    ],
  })
  assert.equal(isAvailable(at(2026, 6, 10, 9)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 13)), false)
  assert.equal(isAvailable(at(2026, 6, 10, 11)), true)
})

test("an excluded Friday skips both weekday windows without changing the next Friday", () => {
  const days = ["mon", "tue", "wed", "thu", "fri"]
  const windows = [{ days, start: "01:00", end: "04:00" }, { days, start: "06:00", end: "10:00" }]
  const usual = compileSchedule({ windows })
  const empty = compileSchedule({ windows, excludeDates: [] })
  const holiday = compileSchedule({ windows, excludeDates: ["2027-01-01"] })
  for (const hour of [1, 6]) {
    const friday = at(2027, 1, 1, hour)
    assert.equal(usual(friday), false)
    assert.equal(empty(friday), false)
    assert.equal(holiday(friday), true)
    assert.equal(holiday(at(2027, 1, 8, hour)), false)
  }
})

test("local midnight suspends and resumes an overnight block across an excluded date", () => {
  const available = compileSchedule({
    timezone: "Asia/Shanghai",
    windows: [{ days: ["thu", "fri"], start: "22:00", end: "04:00" }],
    excludeDates: ["2027-01-01"],
  })
  // Both midnights are at 16:00 UTC on the preceding date.
  assert.equal(available(at(2026, 12, 31, 15, 59, 59, 999)), false)
  assert.equal(available(at(2026, 12, 31, 16)), true)
  assert.equal(available(at(2027, 1, 1, 15, 59, 59, 999)), true)
  assert.equal(available(at(2027, 1, 1, 16)), false)
  assert.equal(available(at(2027, 1, 1, 20)), true)
})

test("allow mode keeps the preferred model for the whole excluded 23-hour day", () => {
  const available = compileSchedule({
    mode: "allow",
    timezone: "America/New_York",
    windows: [{ start: "09:00", end: "17:00" }],
    excludeDates: ["2027-03-14"],
  })
  assert.equal(available(at(2027, 3, 14, 4, 59)), false)
  assert.equal(available(at(2027, 3, 14, 5)), true)
  assert.equal(available(at(2027, 3, 14, 16)), true)
  assert.equal(available(at(2027, 3, 15, 3, 59)), true)
  assert.equal(available(at(2027, 3, 15, 4)), false)
})

test("excludeDates accepts real leap days and rejects malformed or impossible dates", () => {
  const windows = [{ start: "00:00", end: "00:00" }]
  const available = compileSchedule({ windows, excludeDates: ["2027-01-01", "2028-02-29"] })
  assert.equal(available(at(2028, 2, 29)), true)
  assert.equal(available(at(2028, 3, 1)), false)
  for (const excludeDates of [
    null, "2027-01-01", [20270101], ["2027-1-01"], ["2027-01-01T00:00:00Z"],
    ["2027-02-29"], ["2100-02-29"], ["2028-02-29", "2027-04-31"],
  ]) {
    assert.throws(() => compileSchedule({ windows, excludeDates }), /excludeDates/, JSON.stringify(excludeDates))
  }
})

test("explicit timezone converts the instant to local wall clock", () => {
  const isAvailable = compileSchedule({
    timezone: "America/New_York",
    windows: [{ start: "09:00", end: "17:00" }],
  })
  // 2026-06-10 20:30 UTC == 16:30 EDT (UTC-4): inside.
  assert.equal(isAvailable(at(2026, 6, 10, 20, 30)), false)
  // 2026-06-10 01:30 UTC == 21:30 EDT on Jun 9: outside.
  assert.equal(isAvailable(at(2026, 6, 10, 1, 30)), true)
})

test("DST fall back: same UTC hour lands differently across the transition", () => {
  const isAvailable = compileSchedule({
    timezone: "America/New_York",
    windows: [{ start: "09:00", end: "17:00" }],
  })
  // 21:00 UTC is 16:00 EST (inside) before the change (Jun 2026, UTC-4 is EDT;
  // use the EST side after fall-back in Nov 2026) and 17:00 EDT (outside) in summer.
  // Summer (EDT, UTC-4): 2026-06-10 21:00 UTC == 17:00 EDT, half-open end -> outside.
  assert.equal(isAvailable(at(2026, 6, 10, 21)), true)
  // Winter (EST, UTC-5): 2026-11-04 is a Wednesday; 21:00 UTC == 16:00 EST -> inside.
  assert.equal(isAvailable(at(2026, 11, 4, 21)), false)
})

test("DST spring forward: same UTC hour lands differently across the transition", () => {
  const isAvailable = compileSchedule({
    timezone: "America/New_York",
    windows: [{ start: "09:00", end: "17:00" }],
  })
  // 2026-03-07 (Saturday, still EST UTC-5): 21:00 UTC == 16:00 EST -> inside.
  assert.equal(isAvailable(at(2026, 3, 7, 21)), false)
  // 2026-03-11 (Wednesday, EDT UTC-4 after Mar 8 change): 21:00 UTC == 17:00 EDT -> outside.
  assert.equal(isAvailable(at(2026, 3, 11, 21)), true)
})

test("fractional-offset timezone (UTC+5:30) resolves minute boundaries", () => {
  const isAvailable = compileSchedule({
    timezone: "Asia/Kolkata",
    windows: [{ start: "08:30", end: "09:00" }],
  })
  // 03:00 UTC == 08:30 IST: start, half-open includes.
  assert.equal(isAvailable(at(2026, 6, 10, 3, 0)), false)
  // 03:29 UTC == 08:59 IST: still inside.
  assert.equal(isAvailable(at(2026, 6, 10, 3, 29)), false)
  // 03:30 UTC == 09:00 IST: end, excluded.
  assert.equal(isAvailable(at(2026, 6, 10, 3, 30)), true)
})

test("rejects an invalid timezone", () => {
  assert.equal(
    expectRuleError({ windows: [{ start: "09:00", end: "17:00" }], timezone: "Not/AZone" }),
    true,
    "invalid timezone must throw at compile or call time",
  )
})

test("rejects empty windows", () => {
  assert.equal(expectRuleError({ windows: [] }), true, "empty windows must throw")
})

test("rejects malformed times", () => {
  for (const [start, end] of [
    ["25:00", "17:00"],
    ["09:00", "24:00"],
    ["09:60", "17:00"],
    ["09:00", "17:99"],
    ["0900", "17:00"],
    ["9", "17:00"],
    ["09", "17:00"],
    ["09:0", "17:00"],
    ["", "17:00"],
    ["ab:cd", "17:00"],
    ["09:00", ""],
    ["-1:00", "17:00"],
  ]) {
    assert.equal(
      expectRuleError({ windows: [{ start, end }] }),
      true,
      `time ${start}..${end} must throw`,
    )
  }
})

test("rejects invalid day names", () => {
  for (const days of [["funday"], ["Monday"], ["mon", "son"], [" MON"], [""], ["mo n"]]) {
    assert.equal(
      expectRuleError({ windows: [{ start: "09:00", end: "17:00", days }] }),
      true,
      `days ${JSON.stringify(days)} must throw`,
    )
  }
})

test("accepts all canonical lowercase day names", () => {
  assert.doesNotThrow(() =>
    compileSchedule({
      windows: [{ start: "09:00", end: "17:00", days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] }],
    }),
  )
})

test("accepts explicit mode and fallback fields", () => {
  assert.doesNotThrow(() =>
    compileSchedule({ mode: "block", fallback: "block", windows: [{ start: "09:00", end: "17:00" }] }),
  )
  assert.doesNotThrow(() =>
    compileSchedule({ mode: "allow", fallback: "allow", windows: [{ start: "09:00", end: "17:00" }] }),
  )
})
