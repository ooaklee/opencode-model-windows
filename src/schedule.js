// Adapted from OpenCode PR #64222. A window belongs to the local day it starts on.
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

export function fields(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " must be an object")
  const unknown = Object.keys(value).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new Error(label + ": unknown option " + (unknown || '""'))
}

function minute(value) {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error("Expected HH:mm (00:00 through 23:59)")
  }
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
}

export function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  // Date can silently normalise impossible days into the following month.
  const day = new Date(value + "T00:00:00Z")
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === value
}

export function compileSchedule(rule) {
  fields(rule, ["mode", "timezone", "windows", "excludeDates", "fallback", "fallbacks"], "rule")
  const { mode = "block", timezone = "UTC", windows, excludeDates = [] } = rule
  if (mode !== "allow" && mode !== "block") throw new Error("mode must be allow or block")
  if (typeof timezone !== "string" || !timezone.trim()) throw new Error("Expected a timezone name")
  if (!Array.isArray(excludeDates)) throw new Error("excludeDates must be an array of YYYY-MM-DD dates")
  for (const [i, date] of excludeDates.entries()) {
    if (!isCalendarDate(date)) throw new Error(`excludeDates[${i}] must be a valid calendar date (YYYY-MM-DD)`)
  }
  const excluded = new Set(excludeDates)
  const formatter = withDate => new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "short",
    ...(withDate && { year: "numeric", month: "2-digit", day: "2-digit", era: "short" }),
  })
  const clock = formatter(excluded.size)
  let calendar = excluded.size ? clock : undefined
  if (!Array.isArray(windows) || !windows.length) throw new Error("At least one window is required")
  const ranges = windows.map((window, i) => {
    fields(window, ["start", "end", "days"], "window " + i)
    const { days = weekdays } = window
    if (!Array.isArray(days) || !days.length || days.some(d => !weekdays.includes(d))) {
      throw new Error("days must contain weekdays from mon through sun")
    }
    return {
      start: minute(window.start), end: minute(window.end), days: new Set(days),
      label: window.start + "–" + window.end,
    }
  })
  function partsAt(date, format) {
    return Object.fromEntries(format.formatToParts(date).map(p => [p.type, p.value]))
  }
  function localDate(parts) {
    const year = parts.era === "BC" ? String(1 - Number(parts.year)) : parts.year
    return `${year.padStart(4, "0")}-${parts.month}-${parts.day}`
  }
  function matchingWindow(parts) {
    const day = weekdays.indexOf(parts.weekday.toLowerCase())
    const now = (Number(parts.hour) % 24) * 60 + Number(parts.minute)
    return ranges.find(({ start, end, days }) => {
      if (start === end) return days.has(weekdays[day])
      if (start < end) return days.has(weekdays[day]) && start <= now && now < end
      if (now < end) return days.has(weekdays[(day + 6) % 7])
      return now >= start && days.has(weekdays[day])
    })
  }
  function available(date) {
    const parts = partsAt(date, clock)
    // Exclusions follow the current local date, even in the tail of yesterday's window.
    if (excluded.size && excluded.has(localDate(parts))) return true
    const inside = Boolean(matchingWindow(parts))
    return mode === "allow" ? inside : !inside
  }
  available.describe = (date, { includeRule } = {}) => {
    // Only status and rules with exclusions need full calendar fields.
    calendar ??= formatter(true)
    const parts = partsAt(date, calendar)
    const day = localDate(parts)
    const skip = excluded.has(day)
    const range = skip ? undefined : matchingWindow(parts)
    return {
      timezone, local: `${day} ${parts.hour}:${parts.minute}`,
      window: range?.label, excluded: skip,
      ...(includeRule && { mode }),
      ...(includeRule && range && range.days.size < 7 && { days: weekdays.filter(d => range.days.has(d)) }),
    }
  }
  return available
}
