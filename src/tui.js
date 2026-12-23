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
      const action = input?.trim()
      if (action && action !== "status") {
        ctx.ui.toast.show({ variant: "warning", message: "Usage: /model-windows status" })
        return
      }
      const sessionID = currentSession()
      const directory = sessionID && ctx.data.session.get(sessionID)?.location?.directory
      if (!directory) {
        ctx.ui.toast.show({ variant: "warning", message: "Open a session first." })
        return
      }

      // Capture the ID before awaiting the server. The route can change in place.
      let message
      try {
        message = await rpc.status({ sessionID }, { location: { directory } })
      } catch {
        message = "Routing status is unavailable. Check that the server plugin is running."
      }
      if (request !== latest || currentSession() !== sessionID) return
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
