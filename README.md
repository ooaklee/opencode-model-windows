# opencode-model-windows

[![npm version](https://img.shields.io/npm/v/%40ooaklee%2Fopencode-model-windows)](https://www.npmjs.com/package/@ooaklee/opencode-model-windows)
[![Plugin CI](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml/badge.svg)](https://github.com/ooaklee/opencode-model-windows/actions/workflows/ci.yml)

Switch OpenCode models on a schedule. Route requests to a fallback during peak pricing hours and return to your pinned model when the window ends. By default, both models share an OpenCode provider. Enable [provider switching](#switching-between-providers) to use separate connections.

[Installing](#installing) · [Configuration](#configuration) · [Preview](#preview-without-sending-a-request) · [Provider switching](#switching-between-providers) · [Rules](#rules) · [Development](#development) · [Licence](#licence)

![Terminal preview showing DeepSeek V4 Pro at 05:59:59 UTC, GLM 5.3 at 06:00 and DeepSeek again at 10:00](https://raw.githubusercontent.com/ooaklee/opencode-model-windows/main/docs/model-windows.gif)

The demo shows the second of two weekday windows in UTC. OmniRoute serves both DeepSeek and GLM under one provider ID. The preview evaluates the schedule locally without provider credentials.

## Installing

Choose one method, then [configure your schedule](#configuration). For npm or Git, start in the directory that contains your project's `opencode.jsonc`.

The examples pin version `0.2.0` for [provider switching](#switching-between-providers). If your npm registry does not have this version, use a [Git checkout](#using-git) that includes `examples/cross-provider.jsonc`. Version `0.1.0` supports same-provider schedules only.

### Using npm

```sh
npm install @ooaklee/opencode-model-windows@0.2.0
```

To use the local installation, replace the example’s `package` value with `"./node_modules/@ooaklee/opencode-model-windows"`.

### Using Git

Clone the repository if you want to customise the plugin or run its tests. Use Node.js 22.19 or later and npm.

```sh
git clone https://github.com/ooaklee/opencode-model-windows.git
cd opencode-model-windows
npm ci --ignore-scripts
cd ..
```

Set `package` to `"./opencode-model-windows"`. OpenCode resolves this path relative to your configuration file.

### Using OpenCode

To let [OpenCode install the package](https://opencode.ai/docs/build/plugins) directly, set `package` to `"@ooaklee/opencode-model-windows@0.2.0"` in your project or global configuration. You can skip the shell commands above.

<details>
<summary>Using the original GitHub release archive</summary>

Download `opencode-model-windows-0.1.0.tgz` and `SHA256SUMS` from the [v0.1.0 release](https://github.com/ooaklee/opencode-model-windows/releases/tag/v0.1.0). In the directory containing your `opencode.jsonc`, verify and install the archive.

```sh
shasum -a 256 -c SHA256SUMS
npm install --ignore-scripts ./opencode-model-windows-0.1.0.tgz
```

This archive predates the npm scope. Set `package` to `"./node_modules/opencode-model-windows"`.

</details>

## Configuration

This example uses one OmniRoute connection for both models. It routes requests to GLM from **01:00 to 04:00 UTC** and **06:00 to 10:00 UTC**, Monday to Friday. At 04:00 and 10:00, the next request uses the pinned DeepSeek model again. Requests already in progress finish on the model that started them.

[DeepSeek charges twice its off-peak token rates](https://api-docs.deepseek.com/quick_start/pricing/) during these windows, except on Chinese public holidays. **The plugin does not check a holiday calendar.** To keep using DeepSeek on a holiday, temporarily remove that weekday from both `days` lists and reload OpenCode. Restore the weekday and reload afterwards.

Save this as `opencode.jsonc`. If you already have a `plugins` array, append just the object inside it. Match `package` to your installation method and choose two model IDs from the same provider in your OpenCode catalogue.

```json
{
  "plugins": [
    {
      "package": "@ooaklee/opencode-model-windows@0.2.0",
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

Restart OpenCode or run `opencode reload`. For this same-provider example, **pin the preferred model** in your session or set it on a dedicated agent. In an unpinned session, OpenCode can reuse the last model that served a request. If the fallback sticks, reselect the preferred model.

See the [complete OmniRoute example](examples/opencode.jsonc). To disable the plugin, remove its entry and reload.

## Preview without sending a request

From the directory containing `opencode.jsonc`, preview the same-provider example on a Friday morning. For a [Git installation](#using-git), replace `npx --yes @ooaklee/opencode-model-windows@0.2.0` in the preview commands with `node ./opencode-model-windows/src/preview.js`.

```sh
npx --yes @ooaklee/opencode-model-windows@0.2.0 opencode.jsonc 2026-12-18T09:45:00Z primary
```

```text
Schedule preview at 2026-12-18T09:45:00.000Z (primary, catalogue not checked)
omni-route/ds/deepseek-v4-pro -> omni-route/zai/glm-5.3
  Next change: 2026-12-18T10:00:00.000Z -> omni-route/ds/deepseek-v4-pro
```

Omit the timestamp and request kind to check the current time for a primary request. The preview reads one file and looks ahead eight days. It does not query the live model catalogue. To check which model served a real request, enable `options.debug` and inspect the assistant message.

## Switching between providers

Set `options.crossProvider` to `true` to switch a pinned session between providers on a schedule. For example, you can use DeepSeek and Z.AI directly with separate OpenCode connections.

1. Connect both providers in OpenCode.
2. Copy the plugin entry from the [cross-provider example](examples/cross-provider.jsonc) into the `plugins` array in `opencode.jsonc`. Replace any existing entry for this plugin.
3. If you installed the plugin locally, use the path from the [installation instructions](#installing). Choose model IDs from your OpenCode catalogue. If you specify `options.kinds`, include `primary`.
4. Run `opencode reload` and pin your preferred model in the session. An agent default alone does not trigger provider switching.

The cross-provider example uses the [same weekday windows and manual holiday adjustments](#configuration).

| Weekday prompt (UTC) | Visible session selection |
| --- | --- |
| 00:59 | Your pinned DeepSeek model and variant |
| 01:00 | GLM with its default variant, or the variant in `fallback` |
| 04:00 | The original DeepSeek model and variant |
| 06:00 | GLM with its default variant, or the variant in `fallback` |
| 10:00 | The original DeepSeek model and variant |

The plugin checks the schedule when you send a prompt to an idle session. A switch changes the visible selection and persists across restarts. Busy sessions, explicitly queued prompts and unpinned sessions do not trigger a switch. Neither tool steps nor background requests trigger provider changes. If the window ends during a response, restoration waits for the next eligible prompt.

**Choose a provider you trust with the session contents.** The fallback provider receives the request and its conversation context. The plugin stores only the preferred and selected model references in OpenCode's plugin storage for that session.

Changing the model or variant manually cancels a pending restoration. The plugin checks the live selection before each switch. If OpenCode misses a selection event and you switch away and back to the identical fallback between prompts, the plugin cannot detect the intervening change. A session that started on GLM has nothing to restore. If you disable the plugin while a fallback is selected, reselect your preferred model manually.

**The current model can still incur charges.** If the catalogue, target model or variant is unavailable, or the switch fails, the plugin warns you and keeps the current selection. OpenCode handles authentication. The plugin never resends your prompt. A switch can persist even if the prompt fails afterwards. The next eligible prompt checks the actual selection before restoring anything.

From the directory containing your cross-provider `opencode.jsonc`, [preview](#preview-without-sending-a-request) the start of each window without sending a provider request.

```sh
npx --yes @ooaklee/opencode-model-windows@0.2.0 opencode.jsonc 2026-12-18T01:00:00Z primary
npx --yes @ooaklee/opencode-model-windows@0.2.0 opencode.jsonc 2026-12-18T06:00:00Z primary
```

## Rules

- Keys are exact `provider/model` references. Nested model IDs are preserved. One rule applies to all variants of that model. A fallback may append `#variant`. Otherwise the original variant is dropped on a switch.
- With `options.crossProvider` omitted or false, both references must have the same provider ID. For example, OmniRoute can switch between `omni-route/ds/…` and `omni-route/zai/…` per request without changing the session selection.
- `block` (default) routes away inside any window. `allow` routes away outside all windows. Omit the rule to leave a model unchanged. Each rule requires a non-empty `windows` array and a fallback.
- Times are local HH:mm in an IANA time zone (default UTC). The start is inclusive, the end exclusive. Equal endpoints mean the entire local day. A Friday 22:00–04:00 window includes early Saturday. Omit days for every day. Repeated local minutes during a DST change match twice and skipped minutes never match.
- Another scheduled model can be a fallback. Up to three hops are allowed. Invalid windows or time zones, cycles and excessively long chains cause setup to fail. Validate with the preview before enabling.
- `options.kinds` defaults to `["primary", "compaction"]`. You can include `"title"` and `"generate"` or use an empty array to disable all routing. Set `options.debug` to true to log substitutions.
- **The original model can still incur charges.** If the plugin cannot read the model catalogue or the chosen fallback model or variant is unavailable, it logs a warning and keeps the original request. OpenCode handles any subsequent provider errors. This plugin does not retry network errors.

## Development

From the Git checkout, run the tests and preview the bundled example.

```sh
npm test
npm run preview -- examples/opencode.jsonc 2026-12-18T09:45:00Z primary
```

For an integration check, run `npm run smoke` with OpenCode 2.2.7 on macOS or Linux. If you use a version manager, set `OPENCODE_BIN` to the absolute path of the executable. The test uses isolated configuration and two local mock providers with distinct dummy credentials. It checks which endpoint receives each request, including after restarting OpenCode. It never needs your provider credentials.

The server plugin has no runtime dependencies. Only the preview CLI uses `jsonc-parser`. Use `npm pack` to create a local installable archive.

This independent OpenCode v2 plugin adapts [OpenCode PR #64222](https://github.com/anomalyco/opencode/pull/64222) and [issue #63712](https://github.com/anomalyco/opencode/issues/63712) using the [experimental model resolve hook](https://opencode.ai/docs/build/plugins/server#model-resolve).

### Dependency updates and checks

[Dependabot](.github/dependabot.yml) checks npm packages and GitHub Actions every Monday at 09:00 London time. It groups minor and patch updates by ecosystem. Major updates get separate pull requests for review. Dependabot can also propose security fixes between scheduled checks. Updates require a manual merge.

[Plugin CI](.github/workflows/ci.yml) runs the tests and offline preview on Node.js 22, 24 and 26, checks the workflow with actionlint and smoke-tests the npm tarball against OpenCode 2.2.7 with two local mock providers. When changing the supported CLI version, update the version in `scripts/smoke.mjs`, the release URL and checksum in CI, and this guide.

## Licence

This plugin is distributed under the [MIT licence](LICENSE) and retains the original OpenCode copyright notice.
