/**
 * Catalog mapping: turn a nano-gpt catalog entry into a pi provider model.
 */
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	AGENT_DIR,
	DEFAULT_IMAGE_RESIZE,
	DEFAULT_PROVIDER_SUFFIXES,
	PROVIDER,
	REQUIRE_TOOL_CALLING,
	THINKING_LEVELS,
	canonicalModelId,
	directiveSuffix,
	providerSuffixFor,
	stripSuffixes,
	suffixFor,
	tierFor,
	type CatalogConfig,
	type NanoGptCatalogModel,
} from "./config.js";

// ---------------------------------------------------------------------------
// Catalog mapping
// ---------------------------------------------------------------------------

export function isUsableChatModel(m: NanoGptCatalogModel): boolean {
	// Accept any chat model: input modalities like "text", "text+image",
	// "text+image+video" etc., always with text output ("...->text").
	const modality = m.architecture?.modality ?? "";
	const [inputs, outputs] = modality.split("->");
	if (!outputs?.includes("text") || !inputs?.includes("text")) return false;
	if (REQUIRE_TOOL_CALLING && !m.capabilities?.tool_calling) return false;
	return true;
}

// ---------------------------------------------------------------------------
// DeepSeek compat
// ---------------------------------------------------------------------------

// DeepSeek routes on nano-gpt do not declare a thinking level map, and pi only
// builds one inside its openai-completions adapter, which this provider never
// uses. Without a map pi cannot restrict the level list, so set one here.
export const DEEPSEEK_FALLBACK_EFFORTS = ["none", "low", "high", "max"] as const;

/** Whether a model id routes to a DeepSeek model. A suffix is allowed here. */
export function isDeepseekModelId(id: string): boolean {
	return /deepseek/i.test(id);
}

/**
 * Map pi thinking levels onto the efforts nano-gpt declares for a model. A
 * `null` entry means "not declared", and pi then clamps that level up to the
 * nearest declared one.
 */
export function deepseekThinkingLevelMap(
	efforts: readonly string[] | undefined,
): Record<string, string | null> {
	const declared =
		efforts && efforts.length >= 2 ? [...efforts] : [...DEEPSEEK_FALLBACK_EFFORTS];
	const map: Record<string, string | null> = {
		off: declared.includes("none") ? "none" : (declared[0] ?? "none"),
	};
	for (const level of THINKING_LEVELS) {
		if (level === "off") continue;
		map[level] = declared.includes(level) ? level : null;
	}
	return map;
}

/**
 * Apply the DeepSeek compat pi applies on its own completions path. Returns a
 * copy, because the caller may still hold the original model object.
 */
export function applyDeepseekCompat<T extends ProviderModelConfig>(
	model: T,
	config: CatalogConfig,
	efforts?: readonly string[],
): T {
	const carried = (model as { reasoningEfforts?: readonly string[] }).reasoningEfforts;
	const declared = efforts ?? carried;
	if (!config.deepseekCompat || !isDeepseekModelId(stripSuffixes(model.id, config))) {
		return model;
	}
	const copy = {
		...model,
		compat: {
			...(model as { compat?: Record<string, unknown> }).compat,
			supportsLongCacheRetention: false,
		},
		thinkingLevelMap: deepseekThinkingLevelMap(declared),
	} as T & { reasoningEfforts?: readonly string[] };
	if (declared && declared.length > 0) copy.reasoningEfforts = declared;
	return copy;
}

export function mapCatalogModel(
	m: NanoGptCatalogModel,
	config: CatalogConfig,
): ProviderModelConfig | undefined {
	if (!isUsableChatModel(m)) return undefined;

	const pricing = m.pricing ?? {};
	const perMillion = pricing.unit === undefined || pricing.unit === "per_million_tokens";
	const scale = perMillion ? 1 : 0; // unknown unit: report zero cost rather than guess
	const supportsImages =
		m.capabilities?.vision === true || m.architecture?.input_modalities?.includes("image") === true;

	const reasoning = m.capabilities?.reasoning === true;

	const suffix = directiveSuffix(config, m.id);
	// A null catalog cap means the limit is unknown. Fall back to the full
	// context window instead of 8192 so pi never invents a small cap.
	// clampMaxTokensToContext shrinks this to the available room later.
	const contextWindow = m.context_length ?? 32000;
	const model: ProviderModelConfig = {
		id: `${m.id}${suffix}`,
		name: m.name || m.id,
		reasoning,
		input: supportsImages ? ["text", "image"] : ["text"],
		contextWindow,
		maxTokens: m.max_output_tokens ?? contextWindow,
		cost: {
			input: (pricing.prompt ?? 0) * scale,
			output: (pricing.completion ?? 0) * scale,
			cacheRead: (pricing.cacheReadInputPer1kTokens ?? 0) * 1000 * scale,
			cacheWrite: (pricing.cacheWriteInputPer1kTokens ?? 0) * 1000 * scale,
		},
	};

	// NanoGPT accepts service_tier on OpenAI-compatible requests; only send a
	// tier the model advertises in supported_service_tiers.
	const tier = tierFor(config, m.id);
	if (tier !== "auto") {
		const supported = m.supported_service_tiers ?? [];
		const wireTier = tier === "priority" && supported.includes("fast") && !supported.includes("priority")
			? "fast"
			: tier;
		if (supported.includes(wireTier)) {
			model.samplingParams = { service_tier: wireTier };
		}
	}
	return applyDeepseekCompat(model, config, m.reasoning_efforts);
}

/** Convert a persisted model back into a ProviderModelConfig for offline use. */
export function storedToConfig(m: any, catalogConfig: CatalogConfig): ProviderModelConfig | undefined {
	if (!m || typeof m.id !== "string") return undefined;
	if (m.type !== undefined && m.type !== "chat") return undefined;
	// Older persisted entries used the 8192 fallback. Treat that value as
	// unknown and restore the full context window instead.
	const contextWindow = typeof m.contextWindow === "number" ? m.contextWindow : 32000;
	const maxTokens =
		typeof m.maxTokens === "number" && m.maxTokens !== 8192 ? m.maxTokens : contextWindow;
	const config: ProviderModelConfig = {
		id: canonicalModelId(catalogConfig, m.id),
		name: typeof m.name === "string" ? m.name : m.id,
		reasoning: m.reasoning === true,
		input: Array.isArray(m.input) ? m.input : ["text"],
		contextWindow,
		maxTokens,
		cost:
			m.cost && typeof m.cost === "object"
				? m.cost
				: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	if (m.samplingParams && typeof m.samplingParams === "object") {
		config.samplingParams = m.samplingParams;
	}

	return applyDeepseekCompat(config, catalogConfig, m.reasoningEfforts);
}



/**
 * The settings key for a bare model id: `nanogpt/<bare id>`. Keys written by an
 * older build carried the suffix they produced, so they are stripped back to the
 * bare id. The `:thinking` variant is an identity suffix and is kept.
 */
export function canonicalOverrideKey(config: CatalogConfig, rawKey: string): string {
	const prefixed = rawKey.startsWith(`${PROVIDER}/`);
	const id = prefixed ? rawKey.slice(PROVIDER.length + 1) : rawKey;
	const bare = stripSuffixes(id, config);
	if (bare === "") return rawKey;
	return prefixed ? `${PROVIDER}/${bare}` : bare;
}

/**
 * Move provider suffixes that were stored as per-model routing suffixes into
 * the per-model provider map, so the two settings stay separate. Keys are
 * canonicalized first, because an older build keyed an override by the suffixed
 * id it produced. Returns the number of changed entries.
 */
export function migrateProviderSuffixes(config: CatalogConfig): number {
	const known = new Set([...config.providerSuffixes, ...DEFAULT_PROVIDER_SUFFIXES]);
	let changed = 0;
	const canonicalize = <T extends string>(map: Record<string, T>): Record<string, T> => {
		const next: Record<string, T> = {};
		for (const [key, value] of Object.entries(map)) {
			const canonicalKey = canonicalOverrideKey(config, key);
			if (canonicalKey !== key) changed += 1;
			if (canonicalKey in next) changed += 1;
			next[canonicalKey] = value;
		}
		return next;
	};
	config.modelSuffixes = canonicalize(config.modelSuffixes);
	config.modelServiceTiers = canonicalize(config.modelServiceTiers);
	config.modelProviderSuffixes = canonicalize(config.modelProviderSuffixes);
	for (const [key, value] of Object.entries(config.modelSuffixes)) {
		if (!known.has(value)) continue;
		config.modelProviderSuffixes[key] = value;
		delete config.modelSuffixes[key];
		changed += 1;
	}
	// A provider pin wins over a routing suffix for the same model
	// (`directiveSuffix` prefers the provider map), so a routing entry that a
	// provider entry shadows is dead weight. Drop it so the two per-model
	// dialogs cannot fight over one model.
	for (const key of Object.keys(config.modelSuffixes)) {
		if (!(key in config.modelProviderSuffixes)) continue;
		delete config.modelSuffixes[key];
		changed += 1;
	}
	return changed;
}

/** Merge overlay models on top of base models; overlay wins on the canonical (suffix-stripped) id.
 *  A stale base entry that repeats an overlay id is dropped, so a store written before the
 *  canonical-id change does not keep showing a second row. */
export function merge(
	base: ProviderModelConfig[],
	overlay: ProviderModelConfig[],
	config: CatalogConfig,
): ProviderModelConfig[] {
	const overlayRawIds = new Set(overlay.map((model) => model.id));
	const merged = base.filter((entry) => !overlayRawIds.has(entry.id));
	for (const model of overlay) {
		const bare = stripSuffixes(model.id, config);
		const id = canonicalModelId(config, model.id);
		const entry = model.id === id ? model : { ...model, id };
		const index = merged.findIndex((entry) => stripSuffixes(entry.id, config) === bare);
		if (index >= 0) merged[index] = entry;
		else merged.push(entry);
	}
	return merged;
}

/** Drop later rows that repeat an id. A store written before the canonical-id
 *  change can hold both a bare and a suffixed twin of the same model. */
export function dedupeById(models: ProviderModelConfig[]): ProviderModelConfig[] {
	const seen = new Set<string>();
	return models.filter((model) => {
		if (seen.has(model.id)) return false;
		seen.add(model.id);
		return true;
	});
}

/** Give every model the NanoGPT image resize profile unless it sets its own. */
export function withDefaultImageResize(model: ProviderModelConfig): ProviderModelConfig {
	const existing = model.inputLimits?.images?.resize;
	return {
		...model,
		inputLimits: {
			...model.inputLimits,
			images: {
				...model.inputLimits?.images,
				resize: { ...DEFAULT_IMAGE_RESIZE, ...existing },
			},
		},
	};
}
