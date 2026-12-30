import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import tui from "../src/tui.js"

// Load the optional host modules only in this test process. Keep getters live
// so that changing the terminal size exercises the same bindings as a resize.
const size = { width: 85, height: 22 }
let refresh
export const useTerminalDimensions = () => () => size
export const createEffect = effect => { refresh = effect; effect() }
export const untrack = fn => fn()
export const createMemo = null, createSignal = null, onCleanup = null
export function jsx(type, props) {
  return { type, props }
}

test("the interactive report scrolls, resizes and closes with its workspace", async t => {
  const modules = new Set(["solid-js", "@opentui/solid", "@opentui/solid/jsx-runtime"])
  const hooks = registerHooks({
    resolve(name, context, next) {
      return modules.has(name) ? { url: import.meta.url, shortCircuit: true } : next(name, context)
    },
  })
  t.after(() => hooks.deregister())
  const report = "Workspace\n\nPreferred: lab/" + "long-model".repeat(10)
  const location = { directory: "/demo", workspaceID: "one" }
  let view, command, keys, dismiss
  const dialog = {
    show(render, onClose) { view = render(); dismiss = onClose },
    set() {},
    clear: t.mock.fn(() => dismiss()),
  }
  const stats = t.mock.fn(async () => report)
  const dispose = tui.setup({
    client: { rpc: () => ({ stats }) },
    ui: { dialog, router: { current: () => ({ type: "session", sessionID: "one" }) } },
    data: { session: { get: () => ({ location }) } },
    keymap: { layer(factory) {
      const { mode, commands } = factory()
      if (mode === "global") command = commands[0]
      else keys = Object.fromEntries(commands.map(({ bind, run }) => [bind, run]))
    } },
  })
  await command.run("stats")
  const [, body, footer] = view.props.children
  assert.equal(body.props.children.props.children, report)
  assert.equal(body.props.children.props.wrapMode, "char")
  const moves = []
  body.scrollBy = amount => moves.push(amount)
  body.scrollTo = offset => moves.push(offset)
  keys.down()
  keys.up()
  keys.pagedown()
  size.width = 38
  size.height = 14
  assert.match(footer.props.children(), /PgUp.*Home.*End.*esc/)
  keys.pageup()
  keys.end()
  keys.home()
  assert.deepEqual(moves, [1, -1, 16, -8, Infinity, 0])
  assert.equal(stats.mock.callCount(), 1)
  location.workspaceID = "two"
  refresh()
  assert.equal(dialog.clear.mock.callCount(), 1)
  await command.run("stats")
  dismiss() // Esc is handled by the host. Disposal must not clear a subsequent dialog.
  dispose()
  assert.equal(dialog.clear.mock.callCount(), 1)
})
