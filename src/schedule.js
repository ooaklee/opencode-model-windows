// Adapted from OpenCode PR #64222. A window belongs to the local day it starts on.
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

export function fields(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " must be an object")
  const unknown = Object.keys(value).find(key => !allowed.includes(key))
  if (unknown) throw new Error(label + ": unknown option " + unknown)
}

function minute(value) {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error("Expected HH:mm (00:00 through 23:59)")
  }
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
}

export function compileSchedule(rule) {
  fields(rule, ["mode", "timezone", "windows", "fallback"], "rule")
  const { mode = "block", timezone = "UTC", windows } = rule
  if (mode !== "allow" && mode !== "block") throw new Error("mode must be allow or block")
  if (typeof timezone !== "string" || !timezone.trim()) throw new Error("Expected a timezone name")
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "short",
  })
  if (!Array.isArray(windows) || !windows.length) throw new Error("At least one window is required")
  const ranges = windows.map((window, i) => {
    fields(window, ["start", "end", "days"], "window " + i)
    const { days = weekdays } = window
    if (!Array.isArray(days) || !days.length || days.some(d => !weekdays.includes(d))) {
      throw new Error("days must contain weekdays from mon through sun")
    }
    return { start: minute(window.start), end: minute(window.end), days: new Set(days) }
  })
  return date => {
    const parts = Object.fromEntries(clock.formatToParts(date).map(p => [p.type, p.value]))
    const day = weekdays.indexOf(parts.weekday.toLowerCase())
    const now = (Number(parts.hour) % 24) * 60 + Number(parts.minute)
    const inside = ranges.some(({ start, end, days }) => {
      if (start === end) return days.has(weekdays[day])
      if (start < end) return days.has(weekdays[day]) && start <= now && now < end
      if (now < end) return days.has(weekdays[(day + 6) % 7])
      return now >= start && days.has(weekdays[day])
    })
    return mode === "allow" ? inside : !inside
  }
}
