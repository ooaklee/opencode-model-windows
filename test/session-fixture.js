import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import defaultPlugin from "../src/index.js"
import { parseRef } from "../src/router.js"

export const a = parseRef("deepseek/pro#high")
export const b = parseRef("zai/glm#low")
export const c = parseRef("other/model")
export const window = { days: ["fri"], start: "06:00", end: "10:00" }

export async function fixture(t, options = {}, plugin = defaultPlugin) {
  const at = time => Date.parse("2026-12-18T" + time + "Z")
  t.mock.timers.enable({ apis: ["Date"], now: at("06:00") })
  const warnings = t.mock.method(console, "warn", () => {})
  const events = new EventEmitter()
  const hooks = new Map()
  const store = new Map()
  const switches = []
  const sessions = { one: { model: a, time: {} }, two: { model: a, time: {} } }
  const catalogue = [a, b, c].map(({ providerID, id, variant }) => ({
    providerID, id, enabled: true, variants: variant ? [{ id: variant }] : [],
  }))
  let rpc
  const ctx = {
    location: { directory: "/project" },
    rpc: { async register(_, handlers) {
      rpc = handlers
      return { dispose() { rpc = undefined } }
    } },
    options: { crossProvider: true, models: { "deepseek/pro": { windows: [window], fallback: "zai/glm#low" } }, ...options },
    event: {
      async *subscribe({ signal, types }) {
        for await (const [event] of on(events, "event", { signal })) {
          if (types.includes(event.type)) yield event
        }
      },
    },
    storage: {
      get: async key => structuredClone(store.get(key)),
      async scan({ prefix, after, limit }) {
        const keys = [...store.keys()].filter(key => key.startsWith(prefix) && (!after || key > after)).sort()
        const entries = keys.slice(0, limit).map(key => ({ key, value: structuredClone(store.get(key)) }))
        return { entries, next: keys.length > limit ? entries.at(-1).key : undefined }
      },
      set: async (key, value) => {
        // OpenCode 2.2.7 backs plugin storage with a NOT NULL column.
        if (value === null) throw new Error("Null storage value")
        store.set(key, structuredClone(value))
      },
      remove: async key => store.delete(key),
    },
    session: {
      async hook(name, fn) {
        assert.ok(!hooks.has(name))
        hooks.set(name, fn)
        return { dispose: async () => hooks.delete(name) }
      },
      get: async ({ sessionID }) => structuredClone(sessions[sessionID]),
      async switchModel({ sessionID, model }) {
        switches.push({ sessionID, model })
        const previous = sessions[sessionID].model
        sessions[sessionID].model = model
        events.emit("event", { type: "session.model.selected", data: { sessionID, previous, model } })
      },
    },
    model: { list: async () => ({ data: catalogue }) },
  }
  let dispose = await plugin.setup(ctx)
  t.after(async () => {
    await dispose()
    assert.equal(hooks.size, 0)
    assert.equal(events.listenerCount("event"), 0)
  })
  return {
    get rpc() { return rpc },
    ctx, hooks, store, sessions, switches, warnings, catalogue, events,
    time: time => t.mock.timers.setTime(at(time)),
    prompt: (sessionID = "one", delivery = "steer") => hooks.get("prompt")({ sessionID, delivery }),
    async restart() {
      await dispose()
      assert.equal(hooks.size, 0)
      dispose = await plugin.setup(ctx)
    },
  }
}
