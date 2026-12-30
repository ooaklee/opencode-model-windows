// The panel also sends the state it showed at confirmation. Text commands
// continue to work with their original arguments.
function object(properties, required = Object.keys(properties)) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  }
}

const string = { type: "string" }
const session = object({ sessionID: string })
const change = { sessionID: string, selection: string, expectedPauseUntil: string }
const panel = object({
  selection: string,
  preferred: string,
  confirmed: string,
  predicted: string,
  nextChange: string,
  pauseUntil: string,
})

export const statusRpc = {
  id: "opencode-model-windows",
  methods: {
    status: { input: session, output: string },
    stats: { input: session, output: string },
    clearStats: { input: object({ sessionID: string, confirmed: { type: "boolean" } }), output: string },
    panel: { input: session, output: { anyOf: [panel, { type: "null" }] } },
    pause: { input: object({ ...change, spec: string }, ["sessionID", "spec", "selection"]), output: string },
    resume: { input: object(change, ["sessionID"]), output: string },
  },
  events: {},
}
