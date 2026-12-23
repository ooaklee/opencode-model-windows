import { validPauseSpec } from "./pause.js"
import { label } from "./router.js"
import { statusRpc } from "./rpc.js"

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
      const action = input?.trim() || "status"
      const spec = action.startsWith("pause ") ? action.slice(6) : undefined
      if (action !== "status" && action !== "resume" && !validPauseSpec(spec)) {
        ctx.ui.toast.show({
          variant: "warning",
          message: "Use /model-windows status, pause 30m, pause 2h, pause until 10:00 (UTC) or resume.",
        })
        return
      }
      const sessionID = currentSession()
      const session = sessionID && ctx.data.session.get(sessionID)
      const directory = session?.location?.directory
      if (!directory) {
        ctx.ui.toast.show({ variant: "warning", message: "Open a session first." })
        return
      }

      // A confirmation or server reply may outlive this tab or command.
      const active = () => request === latest && currentSession() === sessionID &&
        ctx.data.session.get(sessionID)?.location?.directory === directory
      const options = { location: { directory } }
      let message
      try {
        if (spec) {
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
        message = action === "status"
          ? "Routing status is unavailable. Check that the server plugin is running."
          : "Could not confirm the change. Check /model-windows status."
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
