// The terminal sends only the active session ID and, for a pause, its time specification and confirmed selection.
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

export const statusRpc = {
  id: "opencode-model-windows",
  methods: {
    status: method({ sessionID }),
    pause: method({ sessionID, spec: { type: "string" }, selection: { type: "string" } }),
    resume: method({ sessionID }),
  },
  events: {},
}
