/**
 * Settings file, catalog config shape, suffix/tier parsing, and enabledModels
 * anchoring. This is the leaf module: it imports no other module here.
 */
import { getAgentDir, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_MAX_CONTINUATIONS, clampContinuationLimit } from "./stop-gate.js";

export const PROVIDER = "nanogpt";
export const CATALOG_URL = "https://api.nano-gpt.com/api/v1/models?detailed=true";
/**
 * pi resolves the agent directory from `PI_CODING_AGENT_DIR`, which `--agent-dir`
 * sets. It is not always `$HOME/.pi/agent`: the container runs with
 * `HOME=/data/home` and `PI_CODING_AGENT_DIR=/data/home/.pi`. A path built from
 * `homedir()` therefore points at a directory that does not exist there, and
 * every file this extension owns lands in the wrong place. Extensions load after
 * main() applies the flag, so reading it here is safe.
 */
export const AGENT_DIR = getAgentDir();
export const SETTINGS_PATH = join(AGENT_DIR, "settings.json");
export const LEGACY_CONFIG_PATH = join(AGENT_DIR, "nanogpt-catalog.json");

/**
 * Per-image resize profile applied to every NanoGPT model. NanoGPT's edge
 * rejects request bodies at 4,500,000 bytes with HTTP 413 (Request Entity Too
 * Large), and pi normally allows a single image's base64 payload to reach
 * 4.5 MiB — above that whole-request cap. Keeping pi-ai's 2000x2000/JPEG q80
 * defaults but lowering maxBytes makes the resizer scale dimensions down until
 * each image fits below the cap. Explicit per-model values still win.
 */
export const DEFAULT_IMAGE_RESIZE = {
	maxWidth: 2000,
	maxHeight: 2000,
	maxBytes: 4_000_000,
	jpegQuality: 80,
} as const;

/** NanoGPT's OpenAI-compatible base. The catalog URL shares this host. */
export const PROVIDER_BASE_URL = "https://api.nano-gpt.com/api/v1";
export const PROVIDER_API = "openai-responses" as const;

/**
 * Models offered before the catalog has been fetched. The provider no longer
 * reads a `models.json` entry, so without a seed the list is empty until the
 * first `refreshModels` completes. These three mirror what that entry carried.
 */
export const SEED_MODELS: ProviderModelConfig[] = [
	{
		id: "z-ai/glm-5.3-flash",
		name: "GLM 5.3 Flash",
		reasoning: true,
		input: ["text", "image"],
		inputLimits: { images: { resize: { ...DEFAULT_IMAGE_RESIZE } } },
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		cost: { input: 0.075, output: 0.25, cacheRead: 0.015, cacheWrite: 0 },
	},
	{
		id: "meta/muse-spark-1.3",
		name: "Muse Spark 1.3",
		reasoning: true,
		input: ["text", "image"],
		inputLimits: { images: { resize: { ...DEFAULT_IMAGE_RESIZE } } },
		contextWindow: 1_048_576,
		maxTokens: 8_192,
		cost: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
	},
	{
		id: "deepseek/deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash",
		reasoning: true,
		input: ["text", "image"],
		inputLimits: { images: { resize: { ...DEFAULT_IMAGE_RESIZE } } },
		contextWindow: 1_048_576,
		maxTokens: 384_000,
		cost: { input: 0.1, output: 0.4, cacheRead: 0.003, cacheWrite: 0 },
	},
];

/** The catalog `refreshModels` persists, keyed by provider id. */
export const MODELS_STORE_PATH = join(AGENT_DIR, "models-store.json");

/**
 * The persisted catalog, read synchronously so it can seed the registration.
 * Every entry is already `ProviderModelConfig`-shaped, so it is passed through.
 * Anything malformed is dropped rather than failing the whole load: a partly
 * broken store must not cost the provider its model list.
 */
function readPersistedModels(): ProviderModelConfig[] {
	try {
		const parsed = JSON.parse(readFileSync(MODELS_STORE_PATH, "utf8")) as {
			nanogpt?: { models?: unknown };
		};
		const models = parsed?.nanogpt?.models;
		if (!Array.isArray(models)) return [];
		const seen = new Set<string>();
		const out: ProviderModelConfig[] = [];
		for (const entry of models) {
			if (entry === null || typeof entry !== "object") continue;
			const id = (entry as { id?: unknown }).id;
			if (typeof id !== "string" || id === "" || seen.has(id)) continue;
			seen.add(id);
			out.push(entry as ProviderModelConfig);
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * What the provider registers. The persisted catalog wins when it holds at
 * least one model; otherwise the three fallbacks keep the provider usable.
 *
 * This matters on a web host. PI WEB fixes the provider baseline when its
 * session daemon starts and cannot rebuild it later, so registering only the
 * three fallbacks leaves every other model unselectable in the UI until the
 * daemon restarts with a fuller list.
 */
export const PROVIDER_MODELS: ProviderModelConfig[] = (() => {
	const persisted = readPersistedModels();
	return persisted.length > 0 ? persisted : SEED_MODELS;
})();

/** Measured NanoGPT /v1/responses whole-request cap: 4,490,000 passes, 4,500,000 returns 413. */
export const PROVIDER_MAX_REQUEST_BYTES = 4_500_000;
/** Reserve room for JSON framing, the system prompt, tool schemas, and UTF-8 expansion. */
export const SAFETY_MARGIN_BYTES = 300_000;
/** Always leave at least this much room for the newest message's images. */
export const MIN_IMAGE_BUDGET_BYTES = 150_000;
/** Do not resize an image that is already at or below its share of the budget. */
export const PER_IMAGE_FLOOR_BYTES = 20_000;

/**
 * Whether the active model is served by NanoGPT. The provider id covers the
 * registered provider. The baseUrl test covers a model pinned through a
 * models.json entry under another provider id.
 */
export function isNanoGptModel(
	model: { provider?: unknown; baseUrl?: unknown } | undefined,
): boolean {
	if (!model) return false;
	return String(model.provider ?? "") === PROVIDER || /nano-gpt\.com/i.test(String(model.baseUrl ?? ""));
}

// Pi drives models through tool calls; only list models that support them.
// Set to false to list every text->text model in the catalog.
export const REQUIRE_TOOL_CALLING = true;

export const SERVICE_TIERS = ["auto", "flex", "fast", "priority"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

// Routing-provider suffixes that the catalog reports per model but that are
// not part of the documented routing list. This is a seed for suffix
// stripping only. The providers a request may pin are chosen per model, so
// the seed is never offered as an editable global list.
export const DEFAULT_PROVIDER_SUFFIXES = [":autoloops", ":cerebras"];

/** The number of rows a searchable list shows at once before it scrolls. */
export const LIST_VISIBLE_ROWS = 12;

/** Settings for the stop guard. */
export interface StopGuardConfig {
	enabled: boolean;
	model: string;
	maxContinuations: number;
}

export const DEFAULT_STOP_GUARD: StopGuardConfig = {
	enabled: true,
	model: "typesafe/jev-latest",
	maxContinuations: DEFAULT_MAX_CONTINUATIONS,
};

/** Read a stop-guard block, falling back field by field. */
export function normalizeStopGuard(raw: unknown): StopGuardConfig {
	const value = (raw ?? {}) as Partial<Record<keyof StopGuardConfig, unknown>>;
	return {
		enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_STOP_GUARD.enabled,
		model: typeof value.model === "string" && value.model.trim() ? value.model.trim() : DEFAULT_STOP_GUARD.model,
		maxContinuations: clampContinuationLimit(value.maxContinuations),
	};
}

export interface CatalogConfig {
	defaultSuffix: string;
	serviceTier: ServiceTier;
	modelSuffixes: Record<string, string>;
	modelServiceTiers: Record<string, ServiceTier>;
	/** Per-model provider pin, appended after the routing suffix. */
	modelProviderSuffixes: Record<string, string>;
	/** Seed of known provider suffixes, used only to strip ids. */
	providerSuffixes: string[];
	deepseekCompat: boolean;
	stopGuard: StopGuardConfig;
}

export const DEFAULT_CONFIG: CatalogConfig = {
	defaultSuffix: "",
	serviceTier: "auto",
	modelSuffixes: {},
	modelServiceTiers: {},
	modelProviderSuffixes: {},
	providerSuffixes: [...DEFAULT_PROVIDER_SUFFIXES],
	deepseekCompat: true,
	stopGuard: { ...DEFAULT_STOP_GUARD },
};

// Documented NanoGPT routing suffixes (https://docs.nano-gpt.com/api-reference/miscellaneous/model-suffixes)
export const ROUTING_SUFFIXES = [
	":speed",
	":fast",
	":throughput",
	":latency",
	":price",
	":cheap",
	":floor",
	":tools",
	":caching",
	":cache",
	":cached",
	":nitro",
	":redaction",
	":redacted",
	":piiredaction",
	":piiredacted",
	":reasoning-exclude",
	":thinking",
	":official",
	":original",
	":online",
];

// Suffix families with a variable tail. Matched at the end of a model id.
export const ROUTING_SUFFIX_PATTERNS = [
	/:memory-\d+$/,
	/:reasoning-effort\/(?:none|low|medium|high|xhigh|max)$/i,
	/:online\/[a-z0-9-]+$/i,
];

/**
 * Suffixes that identify a distinct catalog model instead of a routing
 * preference. Never strip these: nano-gpt lists them as real model ids
 * (`deepseek/deepseek-v4.1-flash:thinking`), so stripping merges different
 * models into one.
 */
export const IDENTITY_SUFFIXES = new Set([":thinking"]);
export const CUSTOM_MODEL_ID = "__custom_model_id__";
export const CUSTOM_SUFFIX_VALUE = "__custom_suffix__";
export const CUSTOM_PROVIDER_VALUE = "__custom_provider__";

export interface ModelEntry {
	id: string;
	name?: string;
	supportedTiers?: string[];
}

export interface NanoGptCatalogModel {
	id: string;
	name?: string;
	context_length?: number;
	// The catalog reports null when the vendor publishes no output cap.
	max_output_tokens?: number | null;
	architecture?: { modality?: string; input_modalities?: string[] };
	capabilities?: {
		reasoning?: boolean;
		vision?: boolean;
		tool_calling?: boolean;
	};
	pricing?: {
		prompt?: number;
		completion?: number;
		cacheReadInputPer1kTokens?: number;
		cacheWriteInputPer1kTokens?: number;
		unit?: string;
	};
	supported_service_tiers?: string[];
	// Reasoning efforts nano-gpt declares for this model. Absent on most
	// entries, and absent entirely from a models-store.json written before
	// this field existed, so a fallback list stands in for it.
	reasoning_efforts?: string[];
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function asTier(value: unknown): ServiceTier | undefined {
	return typeof value === "string" && (SERVICE_TIERS as readonly string[]).includes(value)
		? (value as ServiceTier)
		: undefined;
}

export function asStringRecord(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string") out[key] = entry;
	}
	return out;
}

export function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
}

export function normalizeConfig(raw: unknown): CatalogConfig {
	const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const modelSuffixes = asStringRecord(obj.modelSuffixes);
	const modelServiceTiers: Record<string, ServiceTier> = {};
	for (const [key, value] of Object.entries(asStringRecord(obj.modelServiceTiers))) {
		const tier = asTier(value);
		if (tier) modelServiceTiers[key] = tier;
	}
	return {
		defaultSuffix: typeof obj.defaultSuffix === "string" ? obj.defaultSuffix : DEFAULT_CONFIG.defaultSuffix,
		serviceTier: asTier(obj.serviceTier) ?? DEFAULT_CONFIG.serviceTier,
		modelSuffixes,
		modelServiceTiers,
		modelProviderSuffixes: asStringRecord(obj.modelProviderSuffixes),
		providerSuffixes: Array.isArray(obj.providerSuffixes)
			? asStringArray(obj.providerSuffixes)
			: [...DEFAULT_PROVIDER_SUFFIXES],
		deepseekCompat:
			typeof obj.deepseekCompat === "boolean" ? obj.deepseekCompat : DEFAULT_CONFIG.deepseekCompat,
		stopGuard: normalizeStopGuard(obj.stopGuard),
	};
}

export async function readSettingsJson(): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await readFile(SETTINGS_PATH, "utf8"));
	} catch {
		return {};
	}
}

/**
 * Load the nanogpt config. settings.json `nanogpt` wins; falls back to the
 * legacy nanogpt-catalog.json file.
 */
export async function loadConfig(): Promise<CatalogConfig> {
	const settings = await readSettingsJson();
	if (settings.nanogpt !== undefined) return normalizeConfig(settings.nanogpt);
	try {
		return normalizeConfig(JSON.parse(await readFile(LEGACY_CONFIG_PATH, "utf8")));
	} catch {
		return DEFAULT_CONFIG;
	}
}

export async function saveConfig(config: CatalogConfig): Promise<void> {
	const settings = await readSettingsJson();
	const cleaned: Record<string, unknown> = {
		defaultSuffix: config.defaultSuffix,
		serviceTier: config.serviceTier,
		providerSuffixes: config.providerSuffixes,
		deepseekCompat: config.deepseekCompat,
		stopGuard: config.stopGuard,
	};
	if (Object.keys(config.modelSuffixes).length > 0) cleaned.modelSuffixes = config.modelSuffixes;
	if (Object.keys(config.modelServiceTiers).length > 0) cleaned.modelServiceTiers = config.modelServiceTiers;
	if (Object.keys(config.modelProviderSuffixes).length > 0) {
		cleaned.modelProviderSuffixes = config.modelProviderSuffixes;
	}
	settings.nanogpt = cleaned;
	const [enabledModels] = anchorEnabledModels(
		settings.enabledModels,
		config,
		await getOverlayExactPatterns(config),
	);
	settings.enabledModels = enabledModels;
	await writeFile(SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** Resolve the routing suffix for a canonical model id. */
export function suffixFor(config: CatalogConfig, modelId: string): string {
	const key = `${PROVIDER}/${modelId}`;
	if (key in config.modelSuffixes) return config.modelSuffixes[key];
	if (modelId in config.modelSuffixes) return config.modelSuffixes[modelId];
	return config.defaultSuffix;
}

/** Resolve the service tier for a canonical model id. */
export function tierFor(config: CatalogConfig, modelId: string): ServiceTier {
	const key = `${PROVIDER}/${modelId}`;
	return config.modelServiceTiers[key] ?? config.modelServiceTiers[modelId] ?? config.serviceTier;
}

/**
 * Resolve the provider pin for a canonical model id. NanoGPT accepts one
 * trailing provider suffix, after any routing or identity suffix
 * (`id:thinking:together`), and only for providers the model offers.
 */
export function providerSuffixFor(config: CatalogConfig, modelId: string): string {
	const key = `${PROVIDER}/${modelId}`;
	return config.modelProviderSuffixes[key] ?? config.modelProviderSuffixes[modelId] ?? "";
}

/**
 * The single routing directive NanoGPT accepts after a model id. A provider pin
 * belongs to the same group as a routing preference suffix, so the pin replaces
 * the routing suffix instead of following it: `id:speed:autoloops` is rejected,
 * `id:autoloops` is not.
 */
export function directiveSuffix(config: CatalogConfig, bare: string): string {
	const provider = providerSuffixFor(config, bare);
	return provider === "" ? suffixFor(config, bare) : provider;
}

// ---------------------------------------------------------------------------
// enabledModels pattern anchoring
// ---------------------------------------------------------------------------

export const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Anchor an exact nanogpt enabledModels pattern so it matches the model both
 * bare and with any routing suffix (`id` or `id:<suffix>:…`), but not longer
 * IDs that merely share the prefix (e.g. `-uncensored` variants). Routing
 * suffixes are stripped first so the pattern survives defaultSuffix changes.
 * Patterns in `preserveExact` (models.json overlay IDs, which never receive
 * a suffix) and already-globbed/non-nanogpt/degenerate patterns are kept.
 */
export function anchorEnabledModelPattern(
	pattern: string,
	config: CatalogConfig,
	preserveExact?: ReadonlySet<string>,
): string | undefined {
	if (!pattern.startsWith(`${PROVIDER}/`)) return undefined;
	if (preserveExact?.has(pattern)) return undefined;
	const id = pattern.slice(PROVIDER.length + 1);
	if (id.length === 0 || /[*?[{]/.test(id)) return undefined;
	const canonical = stripSuffixes(id, config);
	const colon = canonical.lastIndexOf(":");
	if (colon !== -1 && THINKING_LEVELS.has(canonical.slice(colon + 1))) {
		return `${PROVIDER}/${canonical.slice(0, colon)}{,:*}:${canonical.slice(colon + 1)}`;
	}
	return `${PROVIDER}/${canonical}{,:*}`;
}

/** Rewrite exact nanogpt patterns in an enabledModels value; returns [next, changedCount]. */
export function anchorEnabledModels(
	patterns: unknown,
	config: CatalogConfig,
	preserveExact?: ReadonlySet<string>,
): [patterns: unknown, changed: number] {
	if (!Array.isArray(patterns)) return [patterns, 0];
	let changed = 0;
	const next = patterns.map((p) => {
		if (typeof p !== "string") return p;
		const anchored = anchorEnabledModelPattern(p, config, preserveExact);
		if (anchored === undefined || anchored === p) return p;
		changed++;
		return anchored;
	});
	return changed > 0 ? [next, changed] : [patterns, 0];
}


// ---------------------------------------------------------------------------
// /nanogpt settings command
// ---------------------------------------------------------------------------

/** Every suffix string that may follow a canonical model id in a configured id. */
export function allSuffixes(config: CatalogConfig): string[] {
	return [
		config.defaultSuffix,
		...Object.values(config.modelSuffixes),
		...Object.values(config.modelProviderSuffixes),
		...config.providerSuffixes,
		...ROUTING_SUFFIXES,
	].filter((s): s is string => s !== "");
}

/** Strip configured or documented routing suffixes from a model id to recover the canonical id. */
export function stripSuffixes(id: string, config: CatalogConfig): string {
	let result = id;
	const suffixes = allSuffixes(config);
	let changed = true;
	while (changed) {
		changed = false;
		for (const suffix of suffixes) {
			if (IDENTITY_SUFFIXES.has(suffix)) continue;
			if (result.endsWith(suffix)) {
				result = result.slice(0, -suffix.length);
				changed = true;
			}
		}
		for (const pattern of ROUTING_SUFFIX_PATTERNS) {
			const match = result.match(pattern);
			if (match && match.index !== undefined) {
				result = result.slice(0, match.index);
				changed = true;
			}
		}
	}
	return result;
}

export function describeConfig(config: CatalogConfig): string {
	const lines = [
		`defaultSuffix: ${config.defaultSuffix || "(none)"}`,
		`serviceTier: ${config.serviceTier}`,
		`deepseekCompat: ${config.deepseekCompat ? "on" : "off"}`,
	];
	if (Object.keys(config.modelSuffixes).length > 0) {
		lines.push(`modelSuffixes: ${JSON.stringify(config.modelSuffixes)}`);
	}
	if (Object.keys(config.modelServiceTiers).length > 0) {
		lines.push(`modelServiceTiers: ${JSON.stringify(config.modelServiceTiers)}`);
	}
	if (Object.keys(config.modelProviderSuffixes).length > 0) {
		lines.push(`modelProviderSuffixes: ${JSON.stringify(config.modelProviderSuffixes)}`);
	}
	if (config.providerSuffixes.length > 0) {
		lines.push(`providerSuffixes (strip seed): ${JSON.stringify(config.providerSuffixes)}`);
	}
	lines.push(
		`Stop guard: ${config.stopGuard.enabled ? "on" : "off"} (decider ${config.stopGuard.model}, limit ${config.stopGuard.maxContinuations})`,
	);
	return lines.join("\n");
}

/** Read the models.json nanogpt model entries; they overlay the live catalog. */
export async function loadModelsJsonOverlay(): Promise<ProviderModelConfig[]> {
	try {
		const raw = JSON.parse(await readFile(join(AGENT_DIR, "models.json"), "utf8"));
		const models = raw?.providers?.[PROVIDER]?.models;
		return Array.isArray(models) ? models : [];
	} catch {
		return [];
	}
}

/** The id an overlay entry adopts: its suffix-stripped id plus the configured directive. */
export function canonicalModelId(config: CatalogConfig, id: string): string {
	const bare = stripSuffixes(id, config);
	return `${bare}${directiveSuffix(config, bare)}`;
}

/** Exact enabledModels patterns that reference models.json overlay entries. */
export async function getOverlayExactPatterns(config: CatalogConfig): Promise<ReadonlySet<string>> {
	const overlay = await loadModelsJsonOverlay();
	return new Set(overlay.map((m) => `${PROVIDER}/${canonicalModelId(config, m.id)}`));
}
