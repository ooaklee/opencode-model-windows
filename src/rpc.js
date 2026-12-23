// Shared by the server and terminal UI. Only the active session ID crosses the wire.
export const statusRpc = {
  id: "opencode-model-windows",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "string" },
    },
  },
  events: {},
}
