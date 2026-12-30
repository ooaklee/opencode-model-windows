# Attributing primary assistant steps

The plugin records primary assistant steps when you [enable statistics](../README.md#enable-statistics). Run `/model-windows stats` from the terminal slash menu to inspect the recorded outcomes across sessions in this workspace. By default, the plugin leaves collection off and does not subscribe to step events. Tests can also supply a synchronous callback as the second argument to [createPlugin](../src/plugin.js).

## What counts as a step

One prompt can produce several assistant messages through tool calls. Each primary assistant message for a configured preferred model can produce one row. The consumer replaces the row with the same workspace and step ID whenever it receives an update.

1. The model resolver snapshots the preference and proposed target. For a session switched across providers, the plugin keeps the preference from before the switch.
2. OpenCode supplies the assistant message ID, agent, dispatch model and UTC start time in milliseconds on `session.step.started`. The observer emits a pending row with the original schedule and first matching window. Excluded dates have a separate flag. The same rules handle overnight windows and allow mode.
3. A matching `session.step.ended` with `stop`, `length` or `tool-calls` confirms the dispatch model. Success without a usable model is unknown. A failed step has no serving model. A retry with the same ID retains the first group and updates the dispatch evidence. Only a resolution after `session.retry.scheduled` can replace the routing decision for that ID.
4. A scheduled substitution needs both a routing decision and a successful step on its target. Only the final target gets credit. A pause, manual selection or retained session pin alone cannot establish a new decision.

For a queued or busy prompt after restart, the observer can read the existing local restoration record. This recovers the preferred model without treating the retained pin as a new scheduled decision.

The [observer](../src/attribution.js) hashes workspace and step identifiers. Rows contain model and schedule labels, timing and outcome data. They exclude raw session IDs, paths, credentials, prompts, responses, endpoints and provider errors. Observation makes no catalogue or provider requests and sends no telemetry.

## Storage and retention

The [history store](../src/history.js) groups keys by a digest of the directory and workspace ID, the UTC start date and a digest of the step identity. A step starting on 1 January expires at midnight UTC on 8 January, even if it finishes later. The original local window and time zone stay with the step. Cleanup runs when the workspace loads, at UTC midnight while it stays open and on the first operation after a date change. An inactive workspace is cleaned up when it next loads.

A pending record keeps the last dispatch evidence, including any scheduled fallback variant, and a flag indicating whether OpenCode scheduled a retry. Changing the variant on retry removes scheduled credit unless a fresh decision confirms it. Completed records group by provider and model and omit the variant. Before matching a start to a queued decision, the plugin checks the stored step ID. It ignores cleared and completed steps. A retry can use a fresh decision only if the preference and target match and the decision was available when the start arrived. The next retry start consumes the flag. If a failed write leaves the flag in storage, the plugin ignores it after restart. A new retry event can still establish a fresh decision.

If the plugin cannot read or save a retry dispatch, it records a gap against the hashed step ID on the retry’s UTC date. On completion it checks for gaps back to the original start date, including across midnight and restarts. A successful step with a dispatch gap counts as **Unknown**, even if another retry follows. The same applies when OpenCode announces a retry but the plugin never sees its start. Finding the step and checking for gaps each take at most seven daily lookups.

A completion can only settle an existing pending record. If a known pending record disappears before completion, the plugin flags incomplete coverage for its original day unless the step was cleared or expired. The internal `read()` method returns the UTC range, collection state, retained outcomes and coverage. Missing evidence or a partial clear marks coverage incomplete. If the store cannot be read, the result signals unavailable history and omits totals. The plugin retries failed gap writes while running and on shutdown. A storage outage that lasts until the process exits can prevent a gap from being saved.

Clearing requires a confirmed command in the same session and workspace. Before deletion, the plugin saves a cutoff timestamp so earlier steps cannot reappear through replay. It retains that timestamp after clearing. For a pending step, it replaces the entire record with a boolean at the hashed key until the original day expires. This prevents a retry with a later timestamp from recreating the step after restart. An interruption leaves an unfinished marker. Repeat the clear command to complete deletion.

## Limits of the evidence

- The resolver has no assistant message ID. The observer matches an eligible resolution by session, agent and timing, using the proposed target to disambiguate concurrent decisions. The observer emits `{ incomplete: true }` if it cannot distinguish two groups, lacks a step ID or loses its subscription. The gap marker does not count as a step. If two requests share the same preference, target, agent and timing, the resolver cannot prove which step prompted the decision.
- Step events alone do not distinguish primary requests from auxiliary ones. If a configured model or fallback starts without a matching resolution or known retry, the plugin flags incomplete coverage without adding a row. This can happen when OpenCode restarts between resolution and dispatch. A missing completion leaves the row pending.
- Confirmation refers to the model reported by OpenCode. A gateway may route the request internally without exposing that choice.
- The observer checks continuity of a carried fallback for up to eight days between observations. Longer gaps mark coverage as incomplete.
- If a session accumulates more than 16 unmatched resolutions, the observer flags a gap and stops matching new steps in that session until the execution ends.
- The in-memory queues and recent replay cache are bounded. The history store uses the stable row identity to deduplicate replayed completions across restarts.

## Verification

The [continuous-session smoke test](../scripts/smoke-session.mjs) compares observations with loopback provider requests, checks timestamps against assistant messages and covers queued prompts, a provider switch, a pause, manual selection and an HTTP 400 failure. A controlled plugin clock drives the schedule while OpenCode supplies real start timestamps. The test checks the report after both unconfirmed and confirmed requests to clear history.

The [report tests](../test/report.test.js) check grouping, counts and percentages. The [statistics tests](../test/statistics.test.js) cover late completions across restarts, workspace boundaries and read-only access. The [example tests](../test/examples.test.js) reproduce the [published report](../README.md#read-the-report) from the bundled configuration and synthetic steps.

The [history tests](../test/history.test.js) cover expiry, restart, workspace isolation and storage failures. The [event tests](../test/attribution.test.js) and [routing tests](../test/attribution-routing.test.js) simulate event reordering, retries, tool loops, ambiguous evidence and schedule boundaries that are difficult to reproduce reliably through the CLI.
