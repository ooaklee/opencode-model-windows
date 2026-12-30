# Model windows in action

[Back to the guide](../README.md) · [v0.6.0](#v060) · [v0.5.1](#v051) · [v0.5.0](#v050) · [v0.4.0](#v040) · [v0.3.0](#v030) · [v0.2.2](#v022) · [v0.2.1](#v021) · [v0.2.0](#v020) · [v0.1.0](#v010)

The previews use fixed UTC times to show which model the plugin would choose. Session recordings use local mock providers.

## v0.6.0

**[See which models served your steps](../README.md#keep-local-routing-history)**

Enable [workspace statistics](../examples/statistics.jsonc) and open `/model-windows stats` in the terminal. In this example, `lab/fast` serves two steps and `lab/backup` serves one during the peak window. The scheduled fallback subtotal is **3/3**. Outside the window, `lab/primary` serves the only step.

![The seven-day report groups steps by window and serving model. After confirming a clear, the report shows no observations.](./routing-statistics.gif)

[Watch the full terminal recording (MP4, 23 seconds)](./routing-statistics.mp4). The recording uses OpenCode 2.7.0 with a controlled schedule clock. Clearing history affects every session in the current workspace. It leaves model selections and pauses unchanged.

## v0.5.1

**[Share a weekday schedule across two models](../examples/omniroute-peak.jsonc)**

This documentation update shows how to use one [named schedule](../README.md#share-a-named-schedule) with two different fallbacks through OmniRoute. The plugin routes primary requests to GLM from 01:00 to 04:00 and 06:00 to 10:00 UTC, Monday to Friday. DeepSeek handles new requests between and after the windows.

![DeepSeek Flash routes to GLM 5.3 Flash and DeepSeek V4 Pro routes to GLM 5.4 during both windows.](routing-preview.gif)

<details>
<summary>See the schedule and both model rules</summary>

![The two model rules share the peak schedule and specify different GLM fallbacks.](schedule-walkthrough.gif)

</details>

## v0.5.0

**[Pause and resume from the terminal panel](../README.md#use-the-terminal-panel)**

Open `/model-windows-panel` and press **→** to choose an hour. **Enter** opens the confirmation with **Cancel** selected. Press **↓** then **Enter** to pause. Confirm **Resume routing** to return to the schedule early.

![At 08:32 the prediction changes from lab/backup to lab/primary until 09:32. Resuming immediately restores lab/backup.](terminal-panel.gif)

The walkthrough replays a session captured in OpenCode 2.2.7 with sample models. The key captions show each action. The session ID is a placeholder.

## v0.4.0

**[Pick the first available fallback](../README.md#choose-an-ordered-fallback)**

This demo uses the [ordered fallback example](../examples/ordered-fallbacks.jsonc) with a simulated catalogue at 08:32. Disabling the first choice moves the prediction to the second. Disabling both keeps the selected model.

In OpenCode, `/model-windows status` checks your session’s catalogue. The offline preview lists the configured choices without checking their availability.

<details>
<summary>Watch the catalogue change</summary>

![Session status predicts lab/fast#low, then lab/backup, then lab/primary as choices become unavailable.](ordered-fallbacks.gif)

</details>

## v0.3.0

**[Share a schedule](../README.md#share-a-named-schedule) and [exclude a date](../README.md#skip-public-holidays-and-other-dates)**

Both models keep their usual selections on 1 January, an excluded Friday. At the same time on 8 January, both use their scheduled fallbacks.

<details>
<summary>Compare the two Fridays</summary>

![The configuration check counts two rules and two windows. At 08:32 on 1 January both models stay selected. On 8 January both use fallbacks.](shared-schedule.gif)

To reproduce the demo from a Git checkout, save a copy of [the named schedule example](../examples/named-schedules.jsonc) as `demo.jsonc` in the repository root. In `plugins[0].options.schedules.peak`, insert `"excludeDates": ["2027-01-01"],` just above `"windows"`.

```sh
node src/preview.js --check demo.jsonc
node src/preview.js demo.jsonc 2027-01-01T08:32Z
node src/preview.js demo.jsonc 2027-01-08T08:32Z
```

The first command validates the configuration. Compare the two previews to see the effect of the exclusion.

</details>

## v0.2.2

**[Catch invalid dates before previewing a route](../README.md#preview-without-sending-a-request)**

The preview rejects 30 February. Correcting the date to Friday 27 February 2026 gives a valid prediction for 08:32.

<details>
<summary>Watch the date correction</summary>

![The invalid calendar date error disappears after the correction and the preview predicts GLM 5.3.](calendar-check.gif)

</details>

This release also made provider switching safer. If OpenCode cannot save the preferred model and variant for restoration, the plugin keeps the current selection.

## v0.2.1

**[Follow two weekday windows](../README.md#configuration)**

This documentation release illustrated both provider setups. The OmniRoute example shows the break between the two windows, when DeepSeek handles requests again.

<details>
<summary>Watch both weekday windows</summary>

![GLM at 01:00, DeepSeek at 04:00, GLM at 06:00 and DeepSeek at 10:00.](weekday-windows.gif)

</details>

## v0.2.0

**[Switch between providers](../README.md#switching-between-providers)**

DeepSeek and Z.AI use separate connections. With provider switching enabled, the next eligible prompt in an idle, pinned session triggers the change. The fallback provider receives the conversation context.

<details>
<summary>Watch the provider switch</summary>

![DeepSeek before 01:00, Z.AI during the first window and DeepSeek again at 04:00.](cross-provider.gif)

</details>

## v0.1.0

**[Route within a single provider](../README.md#one-provider-omniroute)**

OmniRoute serves both models under one provider ID. The request can use GLM during the second window while the session stays pinned to DeepSeek.

<details>
<summary>Watch the OmniRoute preview</summary>

![DeepSeek before 06:00, GLM from 06:00 and DeepSeek again at 10:00.](model-windows.gif)

</details>
