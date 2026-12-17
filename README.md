> **Unmaintained:** I no longer use NanoGPT and will not maintain this package or accept updates.

# pi-nanogpt

A NanoGPT provider for the pi coding agent, plus an image guard that keeps requests under the NanoGPT byte limit.

## What it does

The package has three parts:

| Part | Path | What it does |
| --- | --- | --- |
| NanoGPT catalog | `extensions/nanogpt-catalog/index.ts` | Registers the `nanogpt` provider, fetches the model catalog, applies routing suffixes and service tiers, and repairs stop reasons. |
| Image guard | `extensions/nanogpt-catalog/image-guard.ts` | Drops or shrinks images before a request exceeds the NanoGPT byte cap. |
| NanoGPT tools | `extensions/nanogpt-tools/index.ts` | Registers two tools. `nanogpt_request` calls a NanoGPT REST route with the configured API key. `nanogpt_decide` asks a decisions model for one value per named question and returns the raw answers too. Each question carries a `type` and `instructions`. |

The catalog extension calls the image guard, so you install one path only.

With this package you can:

- Use any NanoGPT model from pi without editing `models.json`.
- Pick a routing suffix or a service tier per model.
- Keep a long run going when the model stops early.

## Install

```sh
pi install git:github.com/DecibillyJoel/pi-nanogpt
```

pi loads the two entry points declared under the `pi` key in `package.json`: `extensions/nanogpt-catalog/index.ts` and `extensions/nanogpt-tools/index.ts`. The image guard is a module the catalog imports. To install by hand instead, copy or link this repository into the pi extension search path.

## Use

Start pi and pick a `nanogpt` model from the model list. The extension adds every model in the NanoGPT catalog.

Two commands change the behaviour:

- `/nanogpt` opens the configuration menu. Use it to pick models, set suffixes and set service tiers.
- `/nanogpt-fix-this` asks the model to diagnose the last failed turn. The extension moves the trigger to the end of your message.

## Configuration

The extension reads and writes the `nanogpt` key in `~/.pi/agent/settings.json`.

| Key | Meaning |
| --- | --- |
| `defaultSuffix` | Routing suffix appended to every bare model id. |
| `modelSuffixes` | Routing suffix for one model. |
| `serviceTier` | Service tier for the request. One of `auto`, `flex`, `fast`, `priority`. |
| `modelServiceTiers` | Service tier for one model. |
| `providerSuffixes` | Provider suffixes to try, in order. |
| `modelProviderSuffixes` | Provider suffix list for one model. |
| `deepseekCompat` | Rewrites DeepSeek reasoning efforts to the values the model accepts. |
| `stopGuard` | Settings for the stop guard. See [Stop guard](#stop-guard). |

## Stop guard

The stop guard continues a run that ends on plain text before the task is done. It asks a decision model whether the stop was intended. An intended stop ends the run. An unintended stop requests one more turn.

The extension sends one POST to `https://api.nano-gpt.com/api/v1/decisions` for each text stop without `✅`. Each call costs money. The guard fails closed: an error, a missing key or a timeout ends the run.

```json
"stopGuard": {
  "enabled": true,
  "model": "typesafe/jev-latest",
  "maxContinuations": 50
}
```

| Key | Meaning |
| --- | --- |
| `enabled` | Turns the guard on or off. |
| `model` | The decision model. |
| `maxContinuations` | The most continuations in one user turn. Default 50. Range 1 to 500. A value outside the range is clamped to it. |

The `/nanogpt` menu has three rows for these settings:

- `Stop guard: on|off` toggles the guard.
- `Stop guard decider: <model>` sets the decision model.
- `Stop guard limit: <n>` sets the continuation limit.

When the guard is on, the extension adds one line to the system prompt. It tells the model to end a finished turn with `✅` and never send `✅` while work remains. A message with `✅` ends the run with no decision call. A new user turn resets the count.

The guard applies to the `nanogpt` provider only.

## Model catalog

The extension fetches `https://api.nano-gpt.com/api/v1/models?detailed=true` at session start. It caches the result through `context.stored` and `context.publish`. A network failure falls back to the cached catalog.

The refresh writes `.nanogpt-last-applied.json` in the agent directory. A settings signature in that file stops a repeated refresh.

## Behaviour notes

1. The extension rewrites a `max_tokens` stop reason to `length`.
2. The extension suppresses the tier-conflict warning after the first message.
3. The extension deletes `service_tier` from a request when the model does not accept it.
4. The image guard runs last. It keeps the newest image and replaces older images with text.

## Uninstall

```sh
pi uninstall git:github.com/DecibillyJoel/pi-nanogpt
```

Then remove the `nanogpt` key from `~/.pi/agent/settings.json` if you no longer want the settings.

## Development

No build step. The files are plain TypeScript sources that pi loads directly.

Typecheck against the pi types that the dev dependencies install:

```sh
npm install
npm run typecheck
```

`npm install` fetches the pi packages that `tsconfig.json` needs to resolve the types.

## License

MIT.
