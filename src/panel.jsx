import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { createPanel, panelTarget, panelView } from "./panel.js"

// OpenCode supplies the Solid runtime, modal key layer and prompt refocusing.
export function showPanel(ctx, rpc) {
  const dialog = ctx.ui.dialog
  let open = true
  dialog.show(() => {
    const [state, setState] = createSignal({})
    const panel = createPanel(ctx, rpc, setState)
    const dimensions = useTerminalDimensions()
    const compact = () => dimensions().width < 55 || dimensions().height < 20
    const view = createMemo(() => panelView(state(), compact()))
    // Keep the action list in view even if long model names wrap.
    const height = () => Math.max(2, dimensions().height - (compact() ? 7 : 10))
    const body = createMemo(() => view().lines.join("\n"))
    let details
    createEffect(() => {
      body()
      details?.scrollTo(0)
    })
    createEffect(() => {
      const target = panelTarget(ctx)
      untrack(() => panel.sync(target))
    })
    onCleanup(panel.dispose)
    ctx.keymap.layer(() => ({
      mode: "modal",
      commands: [
        ...["up", "down", "left", "right", "tab", "shift+tab", "return"].map(bind => ({
          bind, run: () => panel.press(bind),
        })),
        { bind: "pageup", run: () => details?.scrollBy(-height()) },
        { bind: "pagedown", run: () => details?.scrollBy(height()) },
      ],
    }))
    return (
      <box paddingLeft={compact() ? 1 : 2} paddingRight={compact() ? 1 : 2} paddingBottom={1} gap={compact() ? 0 : 1}>
        <box flexDirection="row" justifyContent="space-between">
          <text fg={ctx.theme.text.base}><b>Model windows</b></text>
          <text fg={ctx.theme.text.muted}>esc close</text>
        </box>
        <scrollbox ref={element => { details = element }} maxHeight={height()} flexGrow={0} contentOptions={{ minHeight: 0 }}>
          <text fg={ctx.theme.text.base} wrapMode="char">{body()}</text>
        </scrollbox>
        <text fg={ctx.theme.text.base}>{view().rows.join("\n")}</text>
        <text fg={ctx.theme.text.muted}>{compact() ? "↑↓ move  Enter select  PgUp/Dn" : "↑ ↓ move   Enter select   PgUp/PgDn scroll"}</text>
      </box>
    )
  }, () => { open = false })
  dialog.set({ size: "large", centered: true })
  return () => { if (open) dialog.clear() }
}
