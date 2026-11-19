/**
 * Routing-provider suffix discovery, read from the catalog detail endpoint.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	CATALOG_URL,
	PROVIDER,
	stripSuffixes,
	type CatalogConfig,
	type ModelEntry,
	type NanoGptCatalogModel,
} from "./config.js";
import { isUsableChatModel } from "./models.js";

export const providerSuffixCache = new Map<string, string[]>();

/**
 * Routing providers that the catalog reports for a model. Best effort: a
 * failure or an empty answer leaves the static list in place.
 */
export async function discoverProviderSuffixes(canonicalId: string): Promise<string[]> {
	if (!canonicalId) return [];
	const cached = providerSuffixCache.get(canonicalId);
	if (cached) return cached;
	try {
		const url = `https://api.nano-gpt.com/api/models/${encodeURIComponent(canonicalId)}/providers`;
		const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
		if (!response.ok) return [];
		const data = (await response.json()) as { providers?: Array<{ provider?: unknown }> };
		const suffixes = [
			...new Set(
				(data.providers ?? [])
					.map((entry) => (typeof entry.provider === "string" ? `:${entry.provider}` : ""))
					.filter((suffix) => suffix.length > 1),
			),
		].sort();
		providerSuffixCache.set(canonicalId, suffixes);
		return suffixes;
	} catch {
		return [];
	}
}

/**
 * Canonical NanoGPT model ids for the per-model override pickers. Prefers the
 * live catalog; falls back to the in-memory registry with suffixes stripped.
 */
export async function getCanonicalModels(
	ctx: ExtensionCommandContext,
	config: CatalogConfig,
): Promise<ModelEntry[]> {
	try {
		const response = await fetch(CATALOG_URL, {
			signal: AbortSignal.timeout(8000),
			headers: { accept: "application/json" },
		});
		if (response.ok) {
			const data = (await response.json()) as { data?: NanoGptCatalogModel[] };
			const entries = (data?.data ?? [])
				.filter(isUsableChatModel)
				.map((m) => ({ id: m.id, name: m.name, supportedTiers: m.supported_service_tiers }));
			if (entries.length > 0) {
				return entries.sort((a, b) => a.id.localeCompare(b.id));
			}
		}
	} catch {
		// fall through to the registry snapshot
	}
	const seen = new Set<string>();
	const entries: ModelEntry[] = [];
	for (const model of ctx.modelRegistry.getModelsOfType("chat", PROVIDER)) {
		const id = stripSuffixes(model.id, config);
		if (seen.has(id)) continue;
		seen.add(id);
		entries.push({ id, name: model.name });
	}
	return entries.sort((a, b) => a.id.localeCompare(b.id));
}

export function normalizeSuffix(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "" || trimmed === "(none)") return "";
	return trimmed.startsWith(":") ? trimmed : `:${trimmed}`;
}
