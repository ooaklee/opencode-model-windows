# opencode-model-windows

An OpenCode v2 server plugin that switches models on a schedule. Keep a long coding session running through a peak pricing window by sending the next request to another model on the same OpenCode provider. No proxy, cron jobs or API keys in the plugin.

![Terminal preview showing DeepSeek V4 Pro at 05:59:59 UTC, GLM 5.3 at 06:00 and DeepSeek again at 10:00](https://raw.githubusercontent.com/ooaklee/opencode-model-windows/main/docs/model-windows.gif)

The [example schedule](examples/opencode.jsonc) routes requests from a pinned DeepSeek model to GLM from 06:00 until 10:00 UTC on weekdays. The animation shows [offline previews](#preview-without-sending-a-request) at three fixed times. No provider requests are sent.

Adapted from [OpenCode PR #64222](https://github.com/anomalyco/opencode/pull/64222) and [issue #63712](https://github.com/anomalyco/opencode/issues/63712). This independent plugin uses the [experimental model resolve hook](https://opencode.ai/docs/build/plugins/server#model-resolve). Tested with OpenCode 2.2.7 on macOS and Linux using a local OpenAI-compatible server.

## Install from npm

Add this object to the top-level `plugins` array in your project or global `opencode.jsonc`. OpenCode installs [the npm package](https://www.npmjs.com/package/@ooaklee/opencode-model-windows) for you. Replace the example model IDs with two models from the same provider in your OpenCode catalogue.

```json
{
  "package": "@ooaklee/opencode-model-windows@0.1.0",
  "options": {
    "models": {
      "omni-route/ds/deepseek-v4-pro": {
        "mode": "block",
        "timezone": "UTC",
        "windows": [
          { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "06:00", "end": "10:00" }
        ],
        "fallback": "omni-route/zai/glm-5.3"
      }
    }
  }
}
```

Restart OpenCode or run `opencode reload` to apply your changes. To remove the plugin, remove its entry and reload.

See [the complete two-window example](examples/opencode.jsonc). Set your own schedule and check both models are available in OpenCode. The plugin reads the schedule from your options and checks fallback models against the OpenCode catalogue. It does not change your configuration or fetch prices.

**Pin the preferred model** in your session or set it on a dedicated agent. At 09:45 UTC on Friday the example sends the next eligible request to GLM. At 10:00 UTC an explicitly selected DeepSeek model is available again. An in-flight response is never interrupted. In an unpinned session OpenCode can reuse the last model that served a request. If the fallback sticks, reselect the preferred model. The plugin never guesses that a manual switch was temporary.

## Other installation options

For a local installation, use the same configuration above and replace `package` with the path to your plugin directory. Paths are relative to `opencode.jsonc`. Use `./opencode-model-windows` for a checkout next to the config file or `./node_modules/opencode-model-windows` for the original GitHub archive installed alongside it.

### Install from source

Use Node.js 22.19 or later and npm. If you already have a checkout, start with `npm ci` in the plugin directory.

```sh
git clone https://github.com/ooaklee/opencode-model-windows.git
cd opencode-model-windows
npm ci --ignore-scripts
npm test
npm run smoke
npm run preview -- examples/opencode.jsonc 2026-12-18T09:45:00Z
```

The optional smoke test expects OpenCode 2.2.7 on Linux or macOS. For a version manager, set OPENCODE_BIN to the absolute path of the actual executable. The test uses a private server, isolated config and loopback mock. It never needs your provider credentials.

### Install from the GitHub release

Download `opencode-model-windows-0.1.0.tgz` and `SHA256SUMS` from the [v0.1.0 release](https://github.com/ooaklee/opencode-model-windows/releases/tag/v0.1.0) into an empty directory. Verify the archive and install it there.

```sh
shasum -a 256 -c SHA256SUMS
npm install --ignore-scripts ./opencode-model-windows-0.1.0.tgz
```

The plugin directory is now `node_modules/opencode-model-windows` inside that directory.

## Rules

- Keys are exact `provider/model` references. Nested model IDs are preserved. One rule applies to all variants of that model. A fallback may append `#variant`. Otherwise the original variant is dropped on a switch.
- Both references must have the same provider ID. OmniRoute can switch between `omni-route/ds/…` and `omni-route/zai/…`. A direct `deepseek/…` to `zai/…` switch is unsupported.
- `block` (default) routes away inside any window. `allow` routes away outside all windows. Omit the rule to leave a model unchanged. Each rule requires a non-empty `windows` array and a fallback.
- Times are local HH:mm in an IANA time zone (default UTC). The start is inclusive, the end exclusive. Equal endpoints mean the entire local day. A Friday 22:00–04:00 window includes early Saturday. Omit days for every day. Repeated local minutes during a DST change match twice and skipped minutes never match.
- Another scheduled model can be a fallback. Up to three hops are allowed. Invalid windows, time zones, mismatched provider IDs, cycles and excessively long chains cause setup to fail. Validate with the preview before enabling.
- `options.kinds` defaults to `["primary", "compaction"]`. You can include `"title"` and `"generate"` or use an empty array to disable all routing. Set `options.debug` to true to log substitutions.
- **The original model can still incur charges.** If the plugin cannot read the model catalogue or the chosen fallback model or variant is unavailable, it logs a warning and keeps the original request. OpenCode handles any subsequent provider errors. This plugin does not retry network errors.

## Preview without sending a request

Run the preview against your configuration with npm.

```sh
npx --yes @ooaklee/opencode-model-windows@0.1.0 opencode.jsonc 2026-12-18T09:45:00Z primary
```

From a source checkout, you can try the bundled example.

```sh
npm run preview -- examples/opencode.jsonc
npm run preview -- examples/opencode.jsonc 2026-12-18T09:45:00Z primary
```

The installed npm binary is also called `opencode-model-windows`. Pass one JSONC config containing the plugin entry, optionally followed by an ISO instant with an explicit offset and the request kind. Preview displays each configured route and the next change within eight days, in UTC. It evaluates that file alone and does not query the live catalogue or claim that a request was served. To inspect actual substitutions, enable debug logging and check the assistant message's model.

## Development

The server plugin has no runtime dependencies. It exports an `id` and a `setup` function that OpenCode loads directly. Only the offline preview uses `jsonc-parser`. Use `npm pack` to create a local installable tarball. The test and smoke scripts live in the source distribution.

### Dependency updates and checks

[Dependabot](.github/dependabot.yml) checks npm packages and GitHub Actions every Monday at 09:00 London time. It groups minor and patch updates by ecosystem. Major updates get separate pull requests for review. Dependabot can also propose security fixes between scheduled checks. Updates require a manual merge.

[Plugin CI](.github/workflows/ci.yml) runs the tests and offline preview on Node.js 22, 24 and 26, checks the workflow with actionlint and smoke-tests the npm tarball against OpenCode 2.2.7 with a local mock provider. When changing the supported CLI version, update the version in `scripts/smoke.mjs`, the release URL and checksum in CI, and this guide.

## Licence

This plugin is distributed under the [MIT licence](LICENSE) and retains the original OpenCode copyright notice.
