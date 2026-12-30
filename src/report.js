// History already resolves retries and replays into one row per primary step.
// Use only the recorded schedule, never the current configuration or catalogue.
const outcomes = { unknown: "Unknown", failed: "Failed", pending: "Pending" }

function groupsFor(rows) {
  const groups = new Map()
  for (const row of rows) {
    const { preferred, schedule, timezone, window, days, mode = "block", excluded = false } = row
    const key = JSON.stringify([preferred, schedule, timezone, window, days, mode, excluded])
    let group = groups.get(key)
    if (!group) {
      group = { preferred, schedule, timezone, window, days, mode, excluded, counts: new Map(), total: 0, scheduled: 0 }
      groups.set(key, group)
    }
    const label = row.outcome === "served" ? row.serving : outcomes[row.outcome]
    group.counts.set(label, (group.counts.get(label) ?? 0) + 1)
    group.total++
    if (row.outcome === "served" && row.scheduled && row.serving !== preferred) group.scheduled++
  }
  return [...groups.keys()].sort().map(key => groups.get(key))
}

function share(count, total) {
  const rounded = Math.round(count * 1000 / total) / 10
  let percent = rounded
  if (count > 0 && rounded === 0) percent = "<0.1"
  if (count < total && rounded === 100) percent = ">99.9"
  return count + "/" + total + " (" + percent + "%)"
}

function formatGroup(group) {
  const { preferred, schedule, timezone, window, days, mode, excluded, counts, total, scheduled } = group
  const when = excluded ? "Excluded date" : window ?? "Outside window"
  const rule = [
    schedule ? "Schedule: " + schedule : "Inline",
    when + " " + timezone,
    days?.join(", "),
    mode === "allow" && "allow",
  ].filter(Boolean).join(" · ")

  const states = Object.values(outcomes)
  const labels = [...counts.keys()].filter(name => name !== preferred && !states.includes(name))
  labels.sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b))
  const lines = ["Preferred: " + preferred, rule]
  for (const label of [preferred, ...labels, ...states]) {
    if (counts.has(label)) lines.push(label + "  " + share(counts.get(label), total))
  }
  lines.push("Scheduled fallback  " + share(scheduled, total))
  return lines.join("\n")
}

export function formatStats({ from, to, enabled, unavailable, incomplete, rows = [] }) {
  const header = ["Workspace · " + from + " to " + to + " UTC"]
  if (!enabled) header.push("Collection disabled. Set statistics.enabled to true to record new steps.")
  if (unavailable) return [...header, "Routing history unavailable."].join("\n")
  if (incomplete) header.push("Incomplete coverage. Shares use recorded steps only.")
  if (!rows.length) {
    const empty = incomplete ? "No usable observations in this period." : "No observations in this period."
    return [...header, empty].join("\n")
  }
  return [header.join("\n"), ...groupsFor(rows).map(formatGroup)].join("\n\n")
}
