// Limit each command to the active session ID and its validated arguments.
function method(properties) {
  return {
    input: {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
    output: { type: "string" },
  }
}

const sessionID = { type: "string" }

export const statsPeriods = ["today", "7d", "30d", "all"]

export const statusRpc = {
  id: "opencode-model-windows",
  methods: {
    status: method({ sessionID }),
    pause: method({ sessionID, spec: { type: "string" }, selection: { type: "string" } }),
    resume: method({ sessionID }),
    stats: method({ sessionID, period: { type: "string", enum: statsPeriods } }),
    clearStats: method({ sessionID }),
  },
  events: {},
}
