import { validPauseSpec } from "./pause.js"
import { label } from "./router.js"
import { statsPeriods, statusRpc } from "./rpc.js"

function parseCommand(input) {
  const action = input?.trim() || "status"
  if (action === "status" || action === "resume") return { action }
  if (action === "stats clear") return { action: "clearStats" }
  if (action === "stats") return { action, period: "7d" }
  if (action.startsWith("stats ")) {
    const period = action.slice(6)
    if (statsPeriods.includes(period)) return { action: "stats", period }
  }
  if (action.startsWith("pause ")) {
    const spec = action.slice(6)
    if (validPauseSpec(spec)) return { action: "pause", spec }
  }
}

function failureMessage(action) {
  if (action === "stats") return "Routing statistics are unavailable. Check that the server plugin is running."
  if (action === "clearStats") return "Could not confirm the change. Check /model-windows stats all."
  if (action === "status") return "Routing status is unavailable. Check that the server plugin is running."
  return "Could not confirm the change. Check /model-windows status."
}

export default {
  id: statusRpc.id,
  setup(ctx) {
    const rpc = ctx.client.rpc(statusRpc)
    let latest = 0

    function currentSession() {
      const route = ctx.ui.router.current()
      if (route.type === "session") return route.sessionID
    }

    async function run(input) {
      const request = ++latest
      const command = parseCommand(input)
      if (!command) {
        ctx.ui.toast.show({
          variant: "warning",
          message: "Use /model-windows status, pause 30m, pause 2h, pause until 10:00 (UTC), resume, " +
            "stats [" + statsPeriods.join("|") + "] or stats clear.",
        })
        return
      }
      const { action, spec, period } = command
      const sessionID = currentSession()
      const session = sessionID && ctx.data.session.get(sessionID)
      const { directory, workspaceID } = session?.location ?? {}
      if (!directory) {
        ctx.ui.toast.show({ variant: "warning", message: "Open a session first." })
        return
      }

      // A confirmation or server reply may outlive this tab or command.
      const active = () => {
        if (request !== latest || currentSession() !== sessionID) return false
        const location = ctx.data.session.get(sessionID)?.location
        return location?.directory === directory && location.workspaceID === workspaceID
      }
      const options = { location: workspaceID ? { directory, workspaceID } : { directory } }
      let message
      try {
        if (action === "stats") {
          message = await rpc.stats({ sessionID, period }, options)
        } else if (action === "clearStats") {
          const confirmed = await ctx.ui.dialog.confirm({
            title: "Clear all routing statistics?",
            message: "This permanently deletes all statistics stored by this plugin across all sessions " +
              "at this OpenCode location. Routing is unchanged.",
            label: { confirm: "Clear statistics", cancel: "Cancel" },
          })
          if (confirmed !== true || !active()) return
          message = await rpc.clearStats({ sessionID }, options)
        } else if (action === "pause") {
          const when = spec.startsWith("until ") ? spec + " UTC today" : "for " + spec
          const selected = session.model && label(session.model)
          const confirmed = await ctx.ui.dialog.confirm({
            title: "Pause routing " + when + "?",
            message: "Selection: " + (selected ?? "No pinned model") +
              "\nThis session keeps its selection. The provider may charge peak rates while paused.",
            label: { confirm: "Pause", cancel: "Cancel" },
          })
          if (confirmed !== true || !active()) return
          const model = ctx.data.session.get(sessionID)?.model
          if ((model && label(model)) !== selected) {
            ctx.ui.toast.show({ variant: "warning", message: "Selection changed. Run the pause command again." })
            return
          }
          message = await rpc.pause({ sessionID, spec, selection: selected ?? "unpinned" }, options)
        } else {
          message = await rpc[action]({ sessionID }, options)
        }
      } catch {
        message = failureMessage(action)
      }
      if (!active()) return
      await ctx.ui.dialog.alert({ title: "Model windows", message })
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "model-windows.status",
        title: "Show model routing status",
        group: "Session",
        palette: true,
        slash: { name: "model-windows", arguments: true },
        run,
      }],
    }))
    return () => { latest++ }
  },
}
