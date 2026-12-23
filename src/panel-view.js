import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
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
    // OpenCode 2.2.7 skips the Solid JSX transform inside node_modules.
    // Use the host runtime directly so installed packages work like local copies.
    const text = (children, colour = "base") => jsx("text", {
      get fg() { return ctx.theme.text[colour] },
      wrapMode: "char",
      children,
    })
    const details = jsx("scrollbox", {
      get maxHeight() { return height() },
      flexGrow: 0,
      contentOptions: { minHeight: 0 },
      children: text(body),
    })
    createEffect(() => {
      body()
      details.scrollTo(0)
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
        { bind: "pageup", run: () => details.scrollBy(-height()) },
        { bind: "pagedown", run: () => details.scrollBy(height()) },
      ],
    }))
    return jsx("box", {
      get paddingLeft() { return compact() ? 1 : 2 },
      get paddingRight() { return compact() ? 1 : 2 },
      paddingBottom: 1,
      get gap() { return compact() ? 0 : 1 },
      children: [
        jsx("box", {
          flexDirection: "row",
          justifyContent: "space-between",
          children: [text(jsx("b", { children: "Model windows" })), text("esc close", "muted")],
        }),
        details,
        text(() => view().rows.join("\n")),
        text(() => compact() ? "↑↓ move  Enter select  PgUp/Dn" : "↑ ↓ move   Enter select   PgUp/PgDn scroll", "muted"),
      ],
    })
  }, () => { open = false })
  dialog.set({ size: "large", centered: true })
  return () => { if (open) dialog.clear() }
}
