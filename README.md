# opencode-model-windows

[![npm version](https://img.shields.io/npm/v/%40ooaklee%2Fopencode-model-windows)](https://www.npmjs.com/package/@ooaklee/opencode-model-windows)
[![Plugin CI](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml/badge.svg)](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml)

Switch OpenCode models on a schedule. Use a fallback during peak pricing hours and return to your preferred model when the window ends.

[Install from npm](#install-from-npm) · [Configuration](#configuration) · [Validation](#check-your-configuration) · [Preview](#preview-without-sending-a-request) · [Session status](#check-session-status) · [Statistics](#local-routing-statistics) · [Pause routing](#pause-routing-for-one-session) · [Ordered fallbacks](#choose-an-ordered-fallback) · [Provider switching](#switching-between-providers) · [Rules](#rules) · [Development](#development) · [Licence](#licence)

**Since v0.2.0, you can switch between providers.** Choose the setup that matches your OpenCode connections.

- Use **[one provider](#one-provider-omniroute)** when a gateway such as OmniRoute serves both models. The plugin routes each request without changing the session selection.
- Use **[two providers](#two-providers-deepseek-and-zai)** when you connect to DeepSeek and Z.AI separately. The next prompt in an idle, pinned session triggers the switch. After the window ends, the next eligible prompt restores your original model and variant.

This local preview shows the two-provider route switching to Z.AI at 01:00 UTC and back to DeepSeek at 04:00. It runs without provider credentials.

![Local preview of DeepSeek V4 Pro at 00:59:59 UTC, Z.AI GLM 5.3 at 01:00 and DeepSeek again at 04:00](https://raw.githubusercontent.com/ooaklee/opencode-model-windows/main/docs/cross-provider.gif)

## Install from npm

[OpenCode can install the plugin](https://opencode.ai/docs/build/plugins) directly from npm. Copy **one** of the configurations below into your project or global `opencode.jsonc`. If you already have a `plugins` array, add just the entry inside it. OpenCode downloads the pinned version when it loads the configuration. To disable the plugin, remove its entry and reload.

### Configuration

Replace the model IDs in your chosen example with ones from your OpenCode catalogue. If several models use the same hours, [share a named schedule](#share-a-named-schedule).

Both examples use GLM 5.3 from **01:00 to 04:00 UTC** and **06:00 to 10:00 UTC**, Monday to Friday. DeepSeek V4 Pro handles requests outside those windows, including the gap from 04:00 to 06:00 and weekends.

[DeepSeek charges twice its off-peak token rates](https://api-docs.deepseek.com/quick_start/pricing/) during these windows, except on Chinese public holidays. Both examples repeat every weekday. You can [exclude specific dates](#skip-public-holidays-and-other-dates) without changing the weekday lists.

#### One provider (OmniRoute)

Both model IDs start with `omni-route/`. The plugin chooses a model for each request without changing the visible session selection.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.4.0",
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

[Complete OmniRoute configuration](https://github.com/ooaklee/opencode-model-windows/blob/main/examples/opencode.jsonc) · [Watch the OmniRoute demo](https://raw.githubusercontent.com/ooaklee/opencode-model-windows/main/docs/model-windows.gif)

<details>
<summary>Preview the second window with OmniRoute</summary>

![Terminal preview showing DeepSeek V4 Pro at 05:59:59 UTC, GLM 5.3 at 06:00 and DeepSeek again at 10:00](https://raw.githubusercontent.com/ooaklee/opencode-model-windows/main/docs/model-windows.gif)

</details>

#### Two providers (DeepSeek and Z.AI)

Connect DeepSeek and Z.AI separately in OpenCode. Set `crossProvider` to `true` to let the plugin change the session’s selected provider. **The fallback provider receives your prompt and conversation context.** Only enable this for providers you trust.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.4.0",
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

[Complete cross-provider configuration](https://github.com/ooaklee/opencode-model-windows/blob/main/examples/cross-provider.jsonc) · [When the session changes provider](#switching-between-providers)

### Install locally with npm

If you prefer to manage the dependency yourself, run this command in the directory containing `opencode.jsonc`.

```sh
npm install @ooaklee/opencode-model-windows@0.4.0
```

In [either configuration](#configuration), replace only the `package` value with `"./node_modules/@ooaklee/opencode-model-windows"` and run `opencode reload`. Keep a single plugin entry.

### Using Git

From the directory containing `opencode.jsonc`, clone the repository if you want to customise the plugin or run its tests. Use Node.js 22.19 or later and npm.

```sh
git clone https://github.com/ooaklee/opencode-model-windows.git
cd opencode-model-windows
npm ci --ignore-scripts
cd ..
```

Set `package` to `"./opencode-model-windows"`. OpenCode resolves this path relative to your configuration file. In the validation and preview commands below, replace `npx --yes @ooaklee/opencode-model-windows@0.4.0` with `node ./opencode-model-windows/src/preview.js`.

<details>
<summary>Using the original GitHub release archive</summary>

Download `opencode-model-windows-0.1.0.tgz` and `SHA256SUMS` from the [v0.1.0 release](https://github.com/ooaklee/opencode-model-windows/releases/tag/v0.1.0). In the directory containing your `opencode.jsonc`, verify and install the archive.

```sh
shasum -a 256 -c SHA256SUMS
npm install --ignore-scripts ./opencode-model-windows-0.1.0.tgz
```

This archive predates the npm scope and supports same-provider schedules only. Set `package` to `"./node_modules/opencode-model-windows"`.

</details>

## Check your configuration

Run `--check` before reloading OpenCode or in CI. It validates all plugin rules without a timestamp. Once installed, the check runs offline, leaves your session unchanged and sends no inference requests.

```sh
npx --yes @ooaklee/opencode-model-windows@0.4.0 --check opencode.jsonc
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
npx --yes @ooaklee/opencode-model-windows@0.4.0 --check opencode.jsonc --catalogue models.json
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
npx --yes @ooaklee/opencode-model-windows@0.4.0 opencode.jsonc 2026-12-18T09:45:00Z primary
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

## Local routing statistics

**Collection is off by default.** To try this feature with the [Git installation](#using-git), add the following `statistics` object to the plugin’s `options` in `opencode.jsonc` and run `opencode reload`. The [complete example](examples/statistics.jsonc) uses illustrative prices. Replace them with your own rates, or omit `rates` to count substitutions without estimating costs.

```json
{
  "statistics": {
    "enabled": true,
    "currency": "USD",
    "source": "Example rates",
    "rates": {
      "lab/primary": { "input": 2, "output": 4 },
      "lab/backup": { "input": 1, "output": 3 }
    }
  }
}
```

Open a session in the OpenCode terminal and use the `/model-windows` slash menu.

| Command | Result |
| --- | --- |
| `/model-windows stats` | Show the last seven UTC calendar days, including today. |
| `/model-windows stats today` | Show completions since midnight UTC. |
| `/model-windows stats 7d`, `30d` or `all` | Choose seven days, 30 days or all saved records. |
| `/model-windows stats clear` | Confirm deletion across all sessions at this location. Routing, pauses and pins stay intact. |

A substitution counts when a **primary assistant step** starts on the model selected by the plugin and OpenCode confirms successful completion. A prompt with tool calls may involve several steps. Failed, interrupted or unattributed steps, previews, manual selections and auxiliary requests don’t count. A provider switch alone doesn’t count either. If the plugin misses the start or finish during a restart, it cannot reconstruct that step.

Pausing routing keeps the current model. A step already dispatched can still count when it finishes. Later steps that simply keep the paused selection don’t count as new substitutions.

### Reading an estimate

Prices are per million tokens. Use exact `provider/model` keys without variants. The report identifies variants, but uses the model’s rates for all variants. The currency defaults to `USD`. Give `source` a short, non-sensitive label identifying your tariff. Change the label when prices change to keep the two periods separate. Records keep their original estimates.

For example, 1,000 uncached input tokens and no other usage at the rates above produce this report.

```text
Confirmed substitutions: 1 (today, UTC)
Coverage: 1/1 · Missing usage: 0 · Missing prices: 0

Rates: USD · Example rates
Total: 1/1 covered · Estimated savings: USD 0.001
lab/primary -> lab/backup: 1/1 covered · Estimated savings: USD 0.001

Estimates assume both models use the same tokens. Output length, caching and agreed rates can change the bill.
```

Reversing those rates shows an estimated extra cost of USD 0.001. The estimate applies both sets of rates to the serving model’s observed usage. It cannot predict how many tokens the preferred model would have used. The plugin uses your configured prices and does not fetch provider tariffs or invoices.

Supply a rate for each category with non-zero usage on **both** models. The categories are `input` (uncached), `output` (visible), `reasoning`, `cacheRead` and `cacheWrite`. Use zero only for a free category. Missing prices and incomplete or all-zero usage count separately and are excluded from the estimate. The plugin can only see the usage OpenCode reports. Each currency and rate source has its own total.

### Privacy and retention

Set `statistics.enabled` to `false` and reload to stop collection. You can still view or clear previous records. The plugin stores one record per confirmed substitution in OpenCode’s local database until you clear it. Records contain the UTC day, model pair, currency, source label and estimated difference or reason an estimate is missing. Hashed location and completion identifiers isolate directories and workspaces and prevent duplicate counts across restarts. Hashes do not encrypt these records. Anyone with database access could see model names and activity dates.

Statistics store no prompts, responses, credentials or raw token counts and send no telemetry. Reading or clearing statistics sends no model request. Storage failures can leave gaps in the report without interrupting routing.

## Pause routing for one session

Since v0.4.0, you can pause routing without editing shared rules. In an open terminal session, select `/model-windows` from the slash menu. If the command is missing, avoid sending it as a prompt.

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

## Choose an ordered fallback

Since v0.4.0, you can use `fallbacks` to list models in order of preference. The [ordered fallback example](examples/ordered-fallbacks.jsonc) routes away from `lab/primary` every day from 06:00 to 10:00 UTC.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.4.0",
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
      "package": "@ooaklee/opencode-model-windows@0.4.0",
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

From the Git checkout, preview the [bundled example](https://github.com/ooaklee/opencode-model-windows/blob/main/examples/named-schedules.jsonc) offline at the start of Friday’s second window. Replace the sample `lab` model IDs before using them in OpenCode.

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

From v0.3.0, add `excludeDates` alongside `windows` in an inline rule or a named schedule. You supply the dates in `YYYY-MM-DD` format. The plugin works offline and does not download a holiday calendar.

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
npx --yes @ooaklee/opencode-model-windows@0.4.0 opencode.jsonc 2026-12-18T01:00:00Z primary
npx --yes @ooaklee/opencode-model-windows@0.4.0 opencode.jsonc 2026-12-18T06:00:00Z primary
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

The server plugin has no runtime dependencies. The CLI uses `jsonc-parser` for validation and previews. Use `npm pack` to create a local installable archive.

This independent OpenCode v2 plugin adapts [OpenCode PR #64222](https://github.com/anomalyco/opencode/pull/64222) and [issue #63712](https://github.com/anomalyco/opencode/issues/63712) using the [experimental model resolve hook](https://opencode.ai/docs/build/plugins/server#model-resolve).

### Tested OpenCode versions

We tested the npm tarball on Apple silicon and in Linux x64 containers under emulation. Each run used two local mock providers, distinct dummy credentials and isolated OpenCode settings.

| OpenCode CLI | Role | macOS arm64 | Linux x64 (emulated) |
| --- | --- | --- | --- |
| [2.2.7](https://github.com/anomalyco/opencode/releases/tag/v2.2.7) | Baseline | 29/29 prompts passed | 29/29 prompts passed |
| [2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7) | Pinned stable release | 29/29 prompts passed | 29/29 prompts passed |

The smoke test checks that each prompt reaches the expected provider and model exactly once, with the expected variant and dummy credential. It covers same-provider routing, switching providers and restoring the original selection after a restart. The ordered fallback checks cover a missing model, a disabled model and a missing variant. One mock returns HTTP 400 deliberately. The test verifies that the error reaches the CLI and no second request is sent.

A separate scenario uses a fixed 06:00–10:00 UTC window. Only the plugin’s test clock advances. A response starts on `lab/primary#high` at 05:59:59. A prompt queued at 06:00 waits for that response and uses the same model. The next eligible prompt switches to `other/backup#low`. Pausing until 10:30 keeps that fallback selected at 10:00. After an early resume, the next eligible prompt restores the original pin.

Another session pauses until 08:30 UTC, then the server restarts. At 08:00, `lab/unrelated#high` serves the request. At exactly 08:30, `lab/backup` serves the next request without changing the pin.

Two more sessions check manual changes. One keeps a different variant after the window ends. In the other, the user switches away from `#low` and back to it between prompts. The plugin must respect that choice even though the final selection looks identical to the automatic fallback.

On macOS or Linux, run `npm run smoke` with OpenCode 2.2.7 on your path. To test another version, set `OPENCODE_VERSION` to the expected version and `OPENCODE_BIN` to the absolute path of its executable. The test checks the CLI version before sending any prompts.

```sh
OPENCODE_VERSION=2.6.7 OPENCODE_BIN=/path/to/opencode npm run smoke
```

### Dependency updates and checks

[Dependabot](https://github.com/ooaklee/opencode-model-windows/blob/main/.github/dependabot.yml) checks npm packages and GitHub Actions every Monday at 09:00 London time. It groups minor and patch updates by ecosystem. Major updates get separate pull requests for review. Dependabot can also propose security fixes between scheduled checks. Updates require a manual merge.

[Plugin CI](https://github.com/ooaklee/opencode-model-windows/blob/main/.github/workflows/ci.yml) runs the tests and offline preview on Node.js 22, 24 and 26 and checks the workflow with actionlint. Separate Linux x64 jobs install the npm tarball and run the smoke test. A failure on one OpenCode version leaves the other job running.

To refresh the stable version, keep the baseline entry in `jobs.smoke.strategy.matrix.include`. Update the stable entry’s `version` and `sha256` together using the [official OpenCode release](https://github.com/anomalyco/opencode/releases/latest). Use the version without the leading `v` and the SHA-256 digest of `opencode-linux-x64.tar.gz` without the `sha256:` prefix. CI verifies the archive before extraction. Check both jobs and update the table and command above with the verified results.

## Licence

This plugin is distributed under the [MIT licence](https://github.com/ooaklee/opencode-model-windows/blob/main/LICENSE) and retains the original OpenCode copyright notice.
