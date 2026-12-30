# opencode-model-windows

[![npm version](https://img.shields.io/npm/v/%40ooaklee%2Fopencode-model-windows)](https://www.npmjs.com/package/@ooaklee/opencode-model-windows)
[![Plugin CI](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml/badge.svg)](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml)

Pin your preferred model in OpenCode. Route new requests to a fallback during peak hours. The first eligible request after the window ends uses your preferred model again.

[Install from npm](#install-from-npm) · [Copy the two-model OmniRoute example](./examples/omniroute-peak.jsonc) · [Demos by version](./docs/README.md)

![Weekday routing preview. DeepSeek Flash uses GLM 5.3 Flash and DeepSeek V4 Pro uses GLM 5.4 from 01:00–04:00 and 06:00–10:00 UTC. Both return to DeepSeek between and after those windows.](./docs/routing-preview.gif)

In this offline preview, DeepSeek Flash and V4 Pro share a [named schedule](#share-a-named-schedule) through OmniRoute. Each has its own GLM fallback for primary requests. Between 04:00 and 06:00 UTC, both use DeepSeek again.

<details>
<summary>See how to set up both windows and fallbacks</summary>

![The peak schedule sets two weekday windows. Flash and Pro each reference peak and specify their own GLM fallback.](./docs/schedule-walkthrough.gif)

</details>

[Configuration](#configuration) · [Validation](#check-your-configuration) · [Preview](#preview-without-sending-a-request) · [Session status](#check-session-status) · [Terminal panel](#use-the-terminal-panel) · [Pause routing](#pause-routing-for-one-session) · [Routing statistics](#keep-local-routing-history) · [Ordered fallbacks](#choose-an-ordered-fallback) · [Provider switching](#switching-between-providers) · [Rules](#rules) · [Development](#development) · [Licence](#licence)

## Install from npm

[OpenCode can install the plugin](https://opencode.ai/docs/build/plugins) directly from npm. Copy **one** of the configurations below into your project or global `opencode.jsonc`. If you already have a `plugins` array, add just the entry inside it. OpenCode downloads the pinned version when it loads the configuration. To disable the plugin, remove its entry and reload.

### Configuration

**Since v0.2.0, you can switch between providers.** Choose the setup that matches your OpenCode connections.

- Use **[one provider](#one-provider-omniroute)** when a gateway such as OmniRoute serves both models. The plugin routes each request without changing the session selection.
- Use **[two providers](#two-providers-deepseek-and-zai)** when you connect to DeepSeek and Z.AI separately. The next prompt in an idle, pinned session triggers the switch. After the window ends, the next eligible prompt restores your original model and variant.

Replace the model IDs in your chosen example with ones from your OpenCode catalogue. If several models use the same hours, [share a named schedule](#share-a-named-schedule).

Both installation examples below use GLM 5.3 from **01:00 to 04:00 UTC** and **06:00 to 10:00 UTC**, Monday to Friday. DeepSeek V4 Pro handles requests outside those windows, including the gap from 04:00 to 06:00 and weekends.

[DeepSeek charges twice its off-peak token rates](https://api-docs.deepseek.com/quick_start/pricing/) during these windows, except on Chinese public holidays. Both examples repeat every weekday. You can [exclude specific dates](#skip-public-holidays-and-other-dates) without changing the weekday lists.

#### One provider (OmniRoute)

Both model IDs start with `omni-route/`. The plugin chooses a model for each request without changing the visible session selection.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.6.0",
      "options": {
        "models": {
          "omni-route/ds/deepseek-v4-pro": {
            "mode": "block",
            "timezone": "UTC",
            "windows": [
              { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "01:00", "end": "04:00" },
              { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "06:00", "end": "10:00" }
            ],
            "fallback": "omni-route/zai/glm-5.3"
          }
        }
      }
    }
  ]
}
```

Restart OpenCode or run `opencode reload`. **Pin the preferred DeepSeek model** in your session or set it on a dedicated agent. At 04:00 and 10:00 UTC, the next request uses DeepSeek again. A response already in progress finishes on the model that started it. In an unpinned session, OpenCode can reuse the last model that served a request. If the fallback sticks, reselect the preferred model.

[Complete OmniRoute configuration](./examples/opencode.jsonc) · [Watch the OmniRoute demo](./docs/model-windows.gif)

<details>
<summary>Preview the second window with OmniRoute</summary>

![Terminal preview showing DeepSeek V4 Pro at 05:59:59 UTC, GLM 5.3 at 06:00 and DeepSeek again at 10:00](./docs/model-windows.gif)

</details>

#### Two providers (DeepSeek and Z.AI)

Connect DeepSeek and Z.AI separately in OpenCode. Set `crossProvider` to `true` to let the plugin change the session’s selected provider. **The fallback provider receives your prompt and conversation context.** Only enable this for providers you trust.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.6.0",
      "options": {
        "crossProvider": true,
        "kinds": ["primary"],
        "models": {
          "deepseek/deepseek-v4-pro": {
            "mode": "block",
            "timezone": "UTC",
            "windows": [
              { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "01:00", "end": "04:00" },
              { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "06:00", "end": "10:00" }
            ],
            "fallback": "zai/glm-5.3"
          }
        }
      }
    }
  ]
}
```

Run `opencode reload` and **pin DeepSeek V4 Pro in the session**. An agent default alone does not trigger a switch. Send a prompt while the session is idle during either window to switch to Z.AI. The next eligible prompt outside the window restores your original DeepSeek model and variant, even after a restart. Changing the selection manually cancels restoration.

[Complete cross-provider configuration](./examples/cross-provider.jsonc) · [When the session changes provider](#switching-between-providers)

<details>
<summary>Watch a session switch between DeepSeek and Z.AI</summary>

![Local preview of DeepSeek V4 Pro at 00:59:59 UTC, Z.AI GLM 5.3 at 01:00 and DeepSeek again at 04:00](./docs/cross-provider.gif)

</details>

### Install locally with npm

If you prefer to manage the dependency yourself, run this command in the directory containing `opencode.jsonc`.

```sh
npm install @ooaklee/opencode-model-windows@0.6.0
```

In [either configuration](#configuration), replace only the `package` value with `"./node_modules/@ooaklee/opencode-model-windows"` and run `opencode reload`. Keep a single plugin entry.

To download the same release as an archive, run `npm pack @ooaklee/opencode-model-windows@0.6.0`. Install the resulting file with `npm install --ignore-scripts ./ooaklee-opencode-model-windows-0.6.0.tgz` and use the same local path.

### Using Git

From the directory containing `opencode.jsonc`, clone the repository if you want to customise the plugin or run its tests. Use Node.js 22.19 or later and npm.

```sh
git clone --branch v0.6.0 https://github.com/ooaklee/opencode-model-windows.git
cd opencode-model-windows
npm ci --ignore-scripts
cd ..
```

Set `package` to `"./opencode-model-windows"`. OpenCode resolves this path relative to your configuration file. In the validation and preview commands below, replace `npx --yes @ooaklee/opencode-model-windows@0.6.0` with `node ./opencode-model-windows/src/preview.js`.

## Check your configuration

Run `--check` before reloading OpenCode or in CI. It validates all plugin rules without a timestamp. Once installed, the check runs offline, leaves your session unchanged and sends no inference requests.

```sh
npx --yes @ooaklee/opencode-model-windows@0.6.0 --check opencode.jsonc
```

The summary counts model rules and windows. Each named schedule’s windows count once, even if several models share it. The check warns if there are no rules, if `kinds` is empty or if a cross-provider rule cannot run because `primary` is missing. By default it reports that the catalogue was not checked.

### Check against a local catalogue

To verify every source and fallback, even outside its windows, pass a JSON snapshot with `--catalogue`. You can prepare it by hand or export it from a running OpenCode server. In the project directory, use `opencode models` to load the catalogue first. Then use `jq` to save only model IDs, availability and variant IDs.

```sh
opencode models > /dev/null
opencode api model.list --param "location[directory]=$PWD" | \
  jq -e '.data | map({providerID, id, enabled, variants: [.variants[] | {id}]})' > models.json
```

Run the check locally or use the saved file in CI. The check itself never contacts OpenCode.

```sh
npx --yes @ooaklee/opencode-model-windows@0.6.0 --check opencode.jsonc --catalogue models.json
```

For example, this `models.json` supports a rule from `lab/primary` to `lab/backup#fast`.

```json
[
  { "providerID": "lab", "id": "primary" },
  { "providerID": "lab", "id": "backup", "enabled": true, "variants": [{ "id": "fast" }] }
]
```

Only `providerID` and `id` are required for each model. OpenCode may omit disabled models from its export. The check reports omitted models as missing and models with `enabled: false` as disabled. It ignores extra fields. A fallback with `#default` needs no entry in `variants`. A catalogue match cannot guarantee authentication, quota or future availability.

The command exits with **0** on success, including warnings, or **1** on error. It reports an unreadable or malformed catalogue separately from invalid configuration, missing or disabled models and unsupported variants.

## Preview without sending a request

From the directory containing `opencode.jsonc`, preview the same-provider example on a Friday morning.

```sh
npx --yes @ooaklee/opencode-model-windows@0.6.0 opencode.jsonc 2026-12-18T09:45:00Z primary
```

```text
Schedule preview at 2026-12-18T09:45:00.000Z (primary, catalogue not checked)
omni-route/ds/deepseek-v4-pro -> omni-route/zai/glm-5.3
  Next change: 2026-12-18T10:00:00.000Z -> omni-route/ds/deepseek-v4-pro
```

Use a valid calendar date and include `Z` or a UTC offset, for example `2024-02-29T23:30:00-02:00`. The preview rejects impossible dates, duplicate model keys in `options.models` and duplicate schedule names in `options.schedules` before showing any routes. For duplicates, it reports both locations as one-based line and column numbers. All these errors return a non-zero exit code.

Omit the timestamp and request kind to check the current time for a primary request. The preview reads one file and looks ahead eight days. It does not query the live model catalogue. To see which model served the last confirmed response, [check session status](#check-session-status).

## Check session status

In an open session in the OpenCode terminal UI, choose **Show model routing status** from the command palette or select `/model-windows` from the slash menu and enter `status`. The plugin opens a read-only dialogue. It makes no inference request and leaves your pin and saved preference unchanged.

The terminal UI loads the command from the same plugin package as the server. If the command is missing, check the plugin version and restart the terminal UI. Avoid submitting the command as plain text in clients without this menu, including OpenCode Desktop. They may send it as a prompt.

For example, with the [shared weekday schedule](#share-a-named-schedule), pin `lab/fast` and run `/model-windows status` after a successful fallback response at 08:32 UTC on Friday.

```text
Selection: lab/fast
Preferred: lab/fast
Last confirmed: lab/backup-fast
Predicted: lab/backup-fast
Schedule: peak
Local time: 2027-01-08 08:32 UTC
Active window: 06:00–10:00
Next change: 2027-01-08T10:00:00.000Z -> lab/fast
```

- **Selection** is the current session pin. **Preferred** is the model to return to after a provider switch. Same-provider substitutions leave the pin alone.
- **Last confirmed** comes from the latest successful assistant step in the available session context. A queued prompt, failed switch or unfinished response is never confirmation. Missing evidence, for example after compaction, appears as `unknown`.
- **Predicted** estimates the next eligible primary request using the current schedule and catalogue. An unpinned session shows `unknown`. The dialogue can explain an unavailable model, a pending restoration or a recent skipped switch. Skip reasons are temporary and disappear on reload.
- **Next change** follows the preferred model’s schedule up to eight days ahead, just like the offline preview. It shows a scheduled change in UTC. An unavailable target can change the actual route. No request runs at that instant. Provider switches wait for the next eligible prompt.

## Use the terminal panel

In an open session, choose **Open model windows panel** from the command palette. You can also select `/model-windows-panel` from the slash menu or use `/model-windows panel`. Opening and refreshing the panel leave the selected provider alone and send no prompts. The panel shows the session ID and omits the conversation title and messages.

At 08:32 UTC, the schedule predicts `lab/backup`. Pausing keeps the pinned `lab/primary` for the next request. Resuming brings back the scheduled fallback. This example uses a fresh session, so **Last confirmed** stays `unknown` throughout.

![Keyboard walkthrough of a one-hour routing pause, its expiry at 09:32 UTC and an early return to lab/backup](./docs/terminal-panel.gif)

1. Press **→** to change the pause from 30 minutes to one hour. Use **←** or **→** to cycle through 15 minutes, 30 minutes, one hour and two hours.
2. Press **Enter** to check the session ID and selection. **Peak rates may apply.** The confirmation starts on **Cancel**. Press **Enter** again to go back without changing anything, or **↓** then **Enter** to pause.
3. After confirming at 08:32 UTC, the panel shows the pause expiry at 09:32 UTC. The prediction changes to the pinned `lab/primary`. Only a successful response can update the last confirmed model.
4. Choose **Resume routing** and confirm to end the pause early. Press **Esc** or choose **Close** to return to the prompt.

Use **↑** and **↓** or **Tab** and **Shift+Tab** to move the `>` marker. On narrow screens, **Page Up** and **Page Down** scroll the details while the controls stay visible. Choose **Refresh** to check for a new response. The panel refreshes when you switch sessions or reach the displayed boundary. Changing session or selection cancels a pending confirmation.

Missing model information appears as `unknown`. If no available fallback can be found, the prediction keeps the current selection. A next change of `none` means there is no predicted boundary in the next eight days. During a pause the panel shows its UTC expiry instead. The panel is optional. If your terminal lacks support, the [status](#check-session-status) and [pause commands](#pause-routing-for-one-session), server plugin and offline preview work independently.

## Pause routing for one session

You can pause routing without editing shared rules. In an open terminal session, select `/model-windows` from the slash menu. If the command is missing, avoid sending it as a prompt.

```text
/model-windows pause 30m
/model-windows pause until 10:00
/model-windows status
/model-windows resume
```

Choose either a positive whole number of minutes or hours (`30m`, `2h`) or a time later today in UTC (`until HH:mm`). Invalid or elapsed times leave an existing pause unchanged. Check the selection before confirming. **Your provider may charge peak rates while routing is paused.**

A pause keeps your current selection, including an active fallback. It suspends substitutions, provider switches and restoration for every request kind in this session. Other sessions follow their own schedules. You can still change models manually, which cancels any pending restoration.

A 30-minute pause starting at 08:00 UTC expires at 08:30 UTC, even if you restart OpenCode. Use `status` to see the selection, predicted model and exact UTC expiry, or `resume` to end the pause early. Neither command sends a prompt, edits your configuration or interrupts a response.

When the pause ends, the next eligible request follows the current schedule. [Switching providers](#switching-between-providers) still requires `crossProvider: true`, a pinned model and an idle session with a non-queued prompt.

## Keep local routing history

Since v0.6.0, `/model-windows stats` shows how often each fallback serves steps across sessions in the current workspace. The report counts primary assistant steps for your configured models. A single prompt can produce several steps when the assistant calls tools and uses their results. Retries of the same step count once.

<details>
<summary>Watch the seven-day report and see how to clear workspace history</summary>

![OpenCode reports two steps on lab/fast and one on lab/backup during peak hours. The preferred model serves the off-peak step.](./docs/routing-statistics.gif)

The [full terminal recording](./docs/routing-statistics.mp4) uses local mock providers in OpenCode 2.7.0.

</details>

### Enable statistics

Collection is off by default. Add `"statistics": { "enabled": true }` alongside `models` in your plugin options and run `opencode reload`. Collection starts with new steps.

This [example](./examples/statistics.jsonc) uses three ordered fallbacks. Replace the sample model IDs with your own.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.6.0",
      "options": {
        "statistics": { "enabled": true },
        "schedules": {
          "peak": {
            "timezone": "UTC",
            "windows": [{ "start": "06:00", "end": "10:00" }]
          }
        },
        "models": {
          "lab/primary": {
            "schedule": "peak",
            "fallbacks": ["lab/fast", "lab/backup", "lab/third"]
          }
        }
      }
    }
  ]
}
```

### Read the report

In an open terminal session, select `/model-windows` from the slash menu and enter `stats`. If the command is missing, avoid submitting it as a prompt. Opening the report makes no provider requests and leaves your selection and pauses unchanged.

Use **↑** and **↓** or **Page Up** and **Page Down** to scroll. **Home** and **End** jump to the first and last lines. Press **Esc** to close. Without the optional terminal UI libraries, choose **Next** to read longer reports or **Close** to stop.

This example shows 100 steps in the `peak` window. The three fallback models handle 38 of them.

```text
Workspace · 2027-01-02 to 2027-01-08 UTC

Preferred: lab/primary
Schedule: peak · 06:00–10:00 UTC
lab/primary  60/100 (60%)
lab/fast  25/100 (25%)
lab/backup  10/100 (10%)
lab/third  3/100 (3%)
Unknown  2/100 (2%)
Scheduled fallback  38/100 (38%)
```

**Scheduled fallback** is a subtotal. It combines the 25 + 10 + 3 confirmed substitutions above. A step counts towards this subtotal only when OpenCode confirms that the scheduled fallback serves it. If a pause keeps a fallback selected, the model can appear in its own row without increasing the subtotal. Skipped candidates receive no credit.

The period covers today and the previous six UTC calendar days. The plugin groups steps by the original preferred provider and model, schedule, window and time zone at step start. Excluded dates and steps outside a window have separate groups.

Each percentage uses all observed steps in its group, including **Unknown** (the step succeeds but the serving model is unclear), **Failed** and **Pending**. A late completion replaces the pending entry, keeping the total unchanged. Reopen the report to see updates.

Retries count once under the original preference and window. If a retry succeeds but the plugin loses the evidence of which model served it, the report shows **Unknown** and gives no scheduled fallback credit.

- **Incomplete coverage** means the plugin lacks some evidence. For example, a restart between model selection and dispatch can leave a step unaccounted for. Percentages use only the recorded steps.
- **No observations** means the period contains no recorded steps. The report shows no percentages.
- **Routing history unavailable** means the plugin cannot read the history.

### Stop recording or clear history

Set `statistics.enabled` to `false` and run `opencode reload`. The report shows **Collection disabled** and keeps existing results visible until they expire.

To delete history for **all sessions in this workspace**, run `/model-windows stats clear` from the slash menu and choose **Clear history**. Choose **Cancel** to keep the records. Clearing works even when collection is disabled. It preserves active pauses and preferred models. If collection stays enabled, the plugin continues recording new steps.

OpenCode stores [step outcomes](./docs/step-attribution.md) locally with model and schedule labels, timestamps and hashed identifiers. Collection excludes prompts, responses, credentials and provider URLs and sends no telemetry. Clearing keeps the clear time and temporary markers for pending steps to prevent retries from recreating them.

## Choose an ordered fallback

Use `fallbacks` to list models in order of preference. The [ordered fallback example](./examples/ordered-fallbacks.jsonc) routes away from `lab/primary` every day from 06:00 to 10:00 UTC.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.6.0",
      "options": {
        "models": {
          "lab/primary": {
            "timezone": "UTC",
            "windows": [{ "start": "06:00", "end": "10:00" }],
            "fallbacks": ["lab/fast#low", "lab/backup"]
          }
        }
      }
    }
  ]
}
```

At 08:00 UTC the plugin checks one OpenCode catalogue snapshot before sending the request. It chooses `lab/fast#low` first. If that model is missing, disabled or lacks `low`, the plugin chooses `lab/backup` with its own default variant. If no choice works or the catalogue is unreadable, the plugin warns once and keeps the current selection. **The original model may still incur charges.**

The plugin follows each candidate’s schedule before moving to the next choice. For example, if `lab/fast` has its own active rule pointing to `lab/third`, the plugin checks `lab/third` before `lab/backup`. It checks the model and variant that would serve the request.

Each path can have up to three hops. Trying another choice at the same level costs no extra hop. The plugin rejects cycles and longer paths anywhere in the list, even outside an active window.

Use either `fallback` or a non-empty `fallbacks` array on each rule. Both work with [named schedules](#share-a-named-schedule). To include another provider, [enable provider switching](#switching-between-providers). **Any eligible provider in the list or a nested rule could receive your conversation context.** Only an eligible primary prompt can change providers. Other requests can use same-provider alternatives.

The [offline preview](#preview-without-sending-a-request) shows the first scheduled path and lists the configured choices in order with availability marked as unverified. Use [`--check --catalogue`](#check-your-configuration) to verify every reference against a local snapshot. The plugin never probes providers or replays a request after an error or rate limit.

## Share a named schedule

Define the weekday windows once in `options.schedules.peak`. Both models use their own fallback from 01:00 to 04:00 and 06:00 to 10:00 UTC. Change either window and run `opencode reload` to update both models.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.6.0",
      "options": {
        "schedules": {
          "peak": {
            "mode": "block",
            "timezone": "UTC",
            "windows": [
              { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "01:00", "end": "04:00" },
              { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "06:00", "end": "10:00" }
            ]
          }
        },
        "models": {
          "lab/fast": { "schedule": "peak", "fallback": "lab/backup-fast" },
          "lab/pro": { "schedule": "peak", "fallback": "lab/backup-pro" }
        }
      }
    }
  ]
}
```

You can mix inline rules and named schedules in `options.models`. For a shared schedule, set `schedule` and either `fallback` or `fallbacks` on each model. The name must match exactly. Each fallback can include its own `#variant`. Switching providers still requires `crossProvider: true`.

Keep `mode`, `timezone`, `windows` and `excludeDates` on the schedule. The plugin rejects per-model timing overrides and schedules that reference other schedules.

From the Git checkout, preview the [bundled example](./examples/named-schedules.jsonc) offline at the start of Friday’s second window. Replace the sample `lab` model IDs before using them in OpenCode.

```sh
node src/preview.js examples/named-schedules.jsonc 2027-01-08T06:00:00Z primary
```

```text
Schedule preview at 2027-01-08T06:00:00.000Z (primary, catalogue not checked)
lab/fast -> lab/backup-fast
  Next change: 2027-01-08T10:00:00.000Z -> lab/fast
lab/pro -> lab/backup-pro
  Next change: 2027-01-08T10:00:00.000Z -> lab/pro
```

## Skip public holidays and other dates

Add `excludeDates` alongside `windows` in an inline rule or a named schedule. You supply the dates in `YYYY-MM-DD` format. The plugin works offline and does not download a holiday calendar.

For example, replace the rule for `omni-route/ds/deepseek-v4-pro` in the [OmniRoute configuration](#one-provider-omniroute) with the following rule.

```json
{
  "mode": "block",
  "timezone": "UTC",
  "excludeDates": ["2027-01-01"],
  "windows": [
    { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "01:00", "end": "04:00" },
    { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "06:00", "end": "10:00" }
  ],
  "fallback": "omni-route/zai/glm-5.3"
}
```

On Friday 1 January 2027, both windows keep DeepSeek. On Friday 8 January, both use GLM again. Exclusions on a named schedule apply to every model using it. Dates never repeat automatically. **The preferred model can still incur charges.**

In both `block` and `allow` modes, the exclusion covers the entire date in the rule’s time zone. A 22:00–04:00 `block` window stops routing away at midnight when the excluded date begins. Normal evaluation resumes at the following midnight, even during an overnight window. For switches between providers, restoration waits for the next eligible prompt.

## Switching between providers

With the [two-provider configuration](#two-providers-deepseek-and-zai), the session selection follows this schedule. If you customise `options.kinds`, include `primary`.

| Weekday prompt (UTC) | Visible session selection |
| --- | --- |
| 00:59 | Your pinned DeepSeek model and variant |
| 01:00 | GLM with its default variant, or the variant in `fallback` |
| 04:00 | The original DeepSeek model and variant |
| 06:00 | GLM with its default variant, or the variant in `fallback` |
| 10:00 | The original DeepSeek model and variant |

The plugin checks the schedule when you send a prompt to an idle session. A switch changes the visible selection and persists across restarts. Busy sessions, explicitly queued prompts and unpinned sessions do not trigger a switch. Neither tool steps nor background requests trigger provider changes. If the window ends during a response, restoration waits for the next eligible prompt.

Before switching providers, the plugin saves the preferred model and variant along with the intended fallback in OpenCode’s plugin storage for that session. If it cannot save them, it warns you and keeps the current selection. If OpenCode rejects the switch, the plugin rolls back the change to the saved selection. If storage also fails during rollback, check the session model manually. The plugin never stores prompts or credentials.

Changing the model or variant manually cancels a pending restoration. The plugin checks the live selection before each switch. If OpenCode misses a selection event and you switch away and back to the identical fallback between prompts, the plugin cannot detect the intervening change. A session that started on GLM has nothing to restore. If you disable the plugin while a fallback is selected, reselect your preferred model manually.

**The current model can still incur charges.** If the catalogue is unreadable, all fallback choices are unavailable or the switch fails, the plugin warns you and keeps the current selection. OpenCode handles authentication. The plugin never resends your prompt. A switch can persist even if the prompt fails afterwards. The next eligible prompt checks the actual selection before restoring anything.

From the directory containing your cross-provider `opencode.jsonc`, [preview](#preview-without-sending-a-request) the start of each window without sending a provider request.

```sh
npx --yes @ooaklee/opencode-model-windows@0.6.0 opencode.jsonc 2026-12-18T01:00:00Z primary
npx --yes @ooaklee/opencode-model-windows@0.6.0 opencode.jsonc 2026-12-18T06:00:00Z primary
```

## Rules

- Keys in `options.models` are exact `provider/model` references. Nested model IDs are preserved. One rule applies to all variants of that model. A fallback may append `#variant`. Otherwise the original variant is dropped on a switch.
- With `options.crossProvider` omitted or false, every fallback must have the same provider ID as its source. For example, OmniRoute can switch between `omni-route/ds/…` and `omni-route/zai/…` per request without changing the session selection.
- `block` (default) routes away inside any window. `allow` routes away outside all windows. Omit the rule to leave a model unchanged. Each rule needs either `fallback` or `fallbacks` and either a non-empty `windows` array or a named `schedule`.
- Times are local HH:mm in an IANA time zone (default UTC). The start is inclusive, the end exclusive. Equal endpoints mean the entire local day. A Friday 22:00–04:00 window includes early Saturday. Omit days for every day. Repeated local minutes during a DST change match twice and skipped minutes never match.
- Another scheduled model can be a fallback. Up to three hops are allowed. Invalid windows or time zones, cycles and excessively long chains cause setup to fail. [Check your configuration](#check-your-configuration) before enabling routing.
- `options.kinds` defaults to `["primary", "compaction"]`. You can include `"title"` and `"generate"` or use an empty array to disable all routing. Set `options.debug` to true to log substitutions.
- **The original model can still incur charges.** If the plugin cannot read the model catalogue or no eligible fallback is available, it logs a warning and keeps the original request. OpenCode handles any subsequent provider errors. This plugin does not retry network errors.

## Development

From the Git checkout, run the tests and preview the bundled example.

```sh
npm test
npm run preview -- examples/opencode.jsonc 2026-12-18T09:45:00Z primary
```

The server plugin has no runtime dependencies. The CLI uses `jsonc-parser` for validation and previews. OpenCode supplies OpenTUI and Solid for the panel and scrollable statistics report. They are optional peers, so headless installs can omit them. Use `npm pack` to create a local installable archive.

This independent OpenCode v2 plugin adapts [OpenCode PR #64222](https://github.com/anomalyco/opencode/pull/64222) and [issue #63712](https://github.com/anomalyco/opencode/issues/63712) using the [experimental model resolve hook](https://opencode.ai/docs/build/plugins/server#model-resolve).

### Tested OpenCode versions

[Plugin CI](./.github/workflows/ci.yml) tests the npm tarball in independent Linux x64 jobs. The [pinned OpenCode baseline](./scripts/opencode-baseline.json) runs even if release discovery fails. CI also selects the highest stable CLI version in each major from v2 onwards, testing each version once. Coverage of v3 and later majors is experimental until we explicitly announce support.

On pull requests, the baseline must pass. Discovery errors and failures on automatically selected versions appear as warnings. Pushes to `main`, manual runs and the daily check scheduled for 05:23 UTC require successful discovery and passing checks for every version. Open a run in [GitHub Actions](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml) to see each version’s role and result.

Before extraction, CI verifies `opencode-linux-x64.tar.gz` against the pinned SHA-256 checksum for the baseline or the release asset’s SHA-256 digest for each discovered version.

To change the baseline, verify the Linux x64 archive against the digest on the [OpenCode release](https://github.com/anomalyco/opencode/releases). Update `version` (without `v`) and `sha256` (without `sha256:`) together in [`scripts/opencode-baseline.json`](./scripts/opencode-baseline.json). Run `npm test` and [smoke-test the new CLI](#reproduce-a-ci-run-locally).

#### Historical results

These results record earlier tests of the npm tarball on Apple silicon and in emulated Linux containers. They do not define the current CI matrix or guarantee support.

| OpenCode CLI | macOS arm64 | Linux x64 (emulated) |
| --- | --- | --- |
| [2.2.7](https://github.com/anomalyco/opencode/releases/tag/v2.2.7) | 29/29 prompts passed | 29/29 prompts passed |
| [2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7) | 29/29 prompts passed | 29/29 prompts passed |

#### Smoke test coverage

The suite uses isolated OpenCode settings, two local mock providers and distinct dummy credentials. No prompts go to live providers.

The smoke test checks that each prompt reaches the expected provider and model exactly once, with the expected variant and dummy credential. It covers same-provider routing, switching providers and restoring the original selection after a restart. The ordered fallback checks cover a missing model, a disabled model and a missing variant. One mock returns HTTP 400 deliberately. The test verifies that the error reaches the CLI and no second request is sent.

The continuous-session test compares [step attribution](./docs/step-attribution.md) with the requests the mock providers receive. It checks that each observed step has one pending update and one outcome, and that a rejected request gets no serving model. It also verifies that clearing the report requires confirmation and preserves the session’s pause and selection. The default plugin leaves this observer off.

A separate scenario uses a fixed 06:00–10:00 UTC window. Only the plugin’s test clock advances. A response starts on `lab/primary#high` at 05:59:59. A prompt queued at 06:00 waits for that response and uses the same model. The next eligible prompt switches to `other/backup#low`. Pausing until 10:30 keeps that fallback selected at 10:00. After an early resume, the next eligible prompt restores the original pin.

Another session pauses until 08:30 UTC, then the server restarts. At 08:00, `lab/unrelated#high` serves the request. At exactly 08:30, `lab/backup` serves the next request without changing the pin.

Two more sessions check manual changes. One keeps a different variant after the window ends. In the other, the user switches away from `#low` and back to it between prompts. The plugin must respect that choice even though the final selection looks identical to the automatic fallback.

#### Reproduce a CI run locally

On macOS or Linux, put the [pinned OpenCode version](./scripts/opencode-baseline.json) on your `PATH` and run `npm run smoke` from the checkout. The suite uses the baseline version by default.

To see which other versions CI would select today, query [OpenCode releases](https://github.com/anomalyco/opencode/releases). Each JSON entry lists a version and either its Linux x64 SHA-256 checksum or an error. Missing archives, invalid checksums and conflicting digests fail only the affected version’s job. The command uses `GH_TOKEN` if set. Anonymous requests can reach GitHub’s rate limit after several runs.

```sh
node scripts/opencode-releases.mjs
```

To test the packaged plugin, replace `X.Y.Z` with the version from the run summary (without the leading `v`) and `/path/to/opencode` with the absolute path to the matching CLI for your platform. The suite checks the CLI version before sending any prompts.

```sh
work=$(mktemp -d)
archive=$(npm pack --ignore-scripts --silent --pack-destination "$work")
npm install --ignore-scripts --prefix "$work/consumer" "$work/$archive"
PLUGIN_DIR="$work/consumer/node_modules/@ooaklee/opencode-model-windows" \
  OPENCODE_VERSION=X.Y.Z OPENCODE_BIN=/path/to/opencode npm run smoke
```

### Dependency updates and checks

[Dependabot](./.github/dependabot.yml) checks npm packages and GitHub Actions every Monday at 09:00 London time. It groups minor and patch updates by ecosystem. Major updates get separate pull requests for review. Dependabot can also propose security fixes between scheduled checks. Updates require a manual merge.

Alongside the [OpenCode compatibility checks](#tested-opencode-versions), CI runs the tests and offline preview on Node.js 22, 24 and 26 and checks the workflow with actionlint.

## Licence

This plugin is distributed under the [MIT licence](./LICENSE) and retains the original OpenCode copyright notice.
