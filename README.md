# pi-nanogpt

NanoGPT provider for pi, plus the request-size guard for images.

## Extensions

| Extension | Path | Purpose |
| --- | --- | --- |
| NanoGPT catalog | `extensions/nanogpt-catalog/index.ts` | Registers the `nanogpt` provider. Fetches the model catalog. Applies routing suffixes and service tiers. Repairs stop reasons. |
| Image guard | `extensions/nanogpt-catalog/image-guard.ts` | Drops or shrinks images before a request exceeds the NanoGPT byte cap. |

The catalog extension calls the image guard. You install one path only.

## Install

Copy or link this package into the pi extension search path, or install it by path:

```sh
pi install /home/user/Projects/GitHub/pi-nanogpt
```

pi loads `extensions/*.ts` and `extensions/<name>/index.ts` from a package.

## Configuration

The extension reads and writes the `nanogpt` key in `~/.pi/agent/settings.json`.

| Key | Meaning |
| --- | --- |
| `defaultSuffix` | Routing suffix appended to every bare model id. |
| `modelSuffixes` | Per-model routing suffix. |
| `serviceTier` | Service tier for the request. One of `auto`, `flex`, `fast`, `priority`. |
| `modelServiceTiers` | Per-model service tier. |
| `providerSuffixes` | Provider suffixes to try, in order. |
| `modelProviderSuffixes` | Per-model provider suffix list. |
| `deepseekCompat` | Rewrites DeepSeek reasoning efforts to the values the model accepts. |
| `stopGuard` | Settings for the stop guard. See [Stop guard](#stop-guard). |

## Commands

- `/nanogpt` opens the configuration menu. Use it to pick models, set suffixes, and set service tiers.
- `/nanogpt-fix-this` asks the model to diagnose the last failed turn. The extension moves the trigger to the end of the user message.

## Stop guard

The stop guard continues a run that ends on plain text before the task is complete.
It asks a decision model whether the stop was intended. An intended stop ends the run.
An unintended stop requests one more turn.

The extension sends one POST to `https://api.nano-gpt.com/api/v1/decisions` for each text stop without `✅`. The call costs money. The guard fails closed: an error, a missing key, or a timeout ends the run.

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

## Behavior notes

1. The extension rewrites a `max_tokens` stop reason to `length`.
2. The extension suppresses the tier-conflict warning after the first message.
3. The extension deletes `service_tier` from a request when the model does not accept it.
4. The image guard runs last. It keeps the newest image and replaces older images with text.

## Development

No build step. The files are plain TypeScript sources that pi loads directly.

Typecheck against the installed pi types:

```sh
node /home/user/Projects/GitHub/pi-paster/node_modules/typescript/lib/tsc.js -p .
```

The local `tsconfig.json` maps the pi packages to the installed declaration files. Change those paths when pi moves.
