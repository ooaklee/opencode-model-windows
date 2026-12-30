import { validPauseSpec } from "./pause.js"
import { label } from "./router.js"
import { statusRpc } from "./rpc.js"

export default {
  id: statusRpc.id,
  setup(ctx) {
    const rpc = ctx.client.rpc(statusRpc)
    let latest = 0
    let closePanel

    function currentSession() {
      const route = ctx.ui.router.current()
      if (route.type === "session") return route.sessionID
    }

    async function run(input) {
      const request = ++latest
      closePanel?.()
      closePanel = undefined
      const action = input?.trim() || "status"
      const spec = action.startsWith("pause ") ? action.slice(6) : undefined
      if (!["status", "panel", "resume", "stats clear"].includes(action) && !validPauseSpec(spec)) {
        ctx.ui.toast.show({
          variant: "warning",
          message: "Use /model-windows panel, status, pause 30m, pause 2h, pause until 10:00 (UTC), resume or stats clear.",
        })
        return
      }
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
      if (action === "panel") {
        // Keep OpenTUI and Solid out of the server and the text commands.
        try {
          const { showPanel } = await import("./panel-view.js")
          if (active()) closePanel = showPanel(ctx, rpc)
        } catch {
          if (active()) ctx.ui.toast.show({ variant: "warning", message: "Panel unavailable. Use /model-windows status." })
        }
        return
      }
      const options = { location: workspaceID ? { directory, workspaceID } : { directory } }
      let message
      try {
        if (action === "stats clear") {
          const confirmed = await ctx.ui.dialog.confirm({
            title: "Clear local routing statistics?",
            message: "This deletes routing history for all sessions in this workspace. " +
              "You cannot undo this. Routing and pauses stay unchanged.",
            label: { confirm: "Clear history", cancel: "Cancel" },
          })
          if (confirmed !== true || !active()) return
          message = await rpc.clearStats({ sessionID, confirmed: true }, options)
        } else if (spec) {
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
        if (action === "status") message = "Routing status is unavailable. Check that the server plugin is running."
        else if (action === "stats clear") message = "Could not confirm whether routing history was cleared."
        else message = "Could not confirm the change. Check /model-windows status."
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
      }, {
        id: "model-windows.panel",
        title: "Open model windows panel",
        group: "Session",
        palette: true,
        slash: { name: "model-windows-panel" },
        run: () => run("panel"),
      }],
    }))
    return () => {
      latest++
      closePanel?.()
    }
  },
}
