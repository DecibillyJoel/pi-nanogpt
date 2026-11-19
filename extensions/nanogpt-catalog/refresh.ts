/**
 * Model refresh on session start, and the scoped-model rewrite that keeps
 * settings.json in step with the catalog.
 */
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	AGENT_DIR,
	IDENTITY_SUFFIXES,
	PROVIDER,
	THINKING_LEVELS,
	stripSuffixes,
	type CatalogConfig,
} from "./config.js";

export const LAST_APPLIED_PATH = join(AGENT_DIR, ".nanogpt-last-applied.json");

/** Thinking level names pi accepts on a scoped-model entry. */
type ThinkingLevelName = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Stable identity of the nanogpt settings, so a start can skip a no-op refresh. */
export function catalogConfigSignature(config: CatalogConfig): string {
	return JSON.stringify(config);
}

/** The settings signature of the previous session start, or undefined. */
export async function readLastAppliedSignature(): Promise<string | undefined> {
	try {
		const raw: unknown = JSON.parse(await readFile(LAST_APPLIED_PATH, "utf8"));
		if (!raw || typeof raw !== "object") return undefined;
		const value = (raw as { signature?: unknown }).signature;
		return typeof value === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

export async function writeLastAppliedSignature(signature: string): Promise<void> {
	try {
		await writeFile(LAST_APPLIED_PATH, `${JSON.stringify({ signature }, null, 2)}\n`, "utf8");
	} catch {
		// A missing watermark only costs one extra refresh on the next start.
	}
}

/**
 * Re-run the nanogpt provider refresh so a settings change reaches the model
 * list at once. `force` skips the provider freshness check and `providers`
 * keeps the work to nanogpt. Returns a short note for the caller to show.
 */
export async function refreshNanogptModels(ctx: ExtensionCommandContext): Promise<string> {
	try {
		const result = await ctx.modelRegistry.refresh({
			providers: [PROVIDER],
			allowNetwork: true,
			force: true,
		});
		const error = result.errors?.get(PROVIDER);
		if (error) return `model list refresh failed: ${error.message}`;
		return "model list refreshed";
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `model list refresh failed: ${message}`;
	}
}

/** The provider and id of one scoped-model entry, or undefined when the entry
 *  does not have the shape pi's own scope resolver produces. */
/**
 * The catalog id behind a scoped entry, with every routing suffix removed.
 * `stripSuffixes` can only drop suffixes the current configuration still
 * knows, so an entry that carries a suffix changed away since start-up keeps
 * it. Fall back to truncating at the last colon segment when the result still
 * ends in something that is neither a thinking level nor a suffix.
 */
export function scopedBareId(rawId: string, config: CatalogConfig): string {
	const stripped = stripSuffixes(rawId, config);
	const tail = stripped.slice(stripped.lastIndexOf(":") + 1);
	if (tail === stripped || THINKING_LEVELS.has(tail) || IDENTITY_SUFFIXES.has(`:${tail}`)) {
		return stripped;
	}
	return stripSuffixes(stripped.slice(0, stripped.lastIndexOf(":")), config);
}

export function scopedModelIdentity(
	entry: unknown,
): { provider: string; id: string; level: ThinkingLevelName | undefined } | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const model = (entry as { model?: unknown }).model;
	if (!model || typeof model !== "object") return undefined;
	const { provider, id } = model as { provider?: unknown; id?: unknown };
	if (typeof provider !== "string" || typeof id !== "string") return undefined;
	if (!provider || !id) return undefined;
	return { provider, id, level: (entry as { thinkingLevel?: ThinkingLevelName }).thinkingLevel };
}

/**
 * Re-point the session's scoped-model list at the models the refreshed
 * registry now reports. pi resolves `enabledModels` to concrete model objects
 * once at startup and never recomputes them on `/reload`, so the `/model`
 * picker's default `scoped` view would otherwise keep a stale suffix. Every
 * entry is resolved again and checked, and the function returns a report
 * instead of writing when anything looks unexpected, because the array is
 * owned by pi. Returns an error or warning line, or undefined when the remap
 * was appended (or was not needed).
 */
export function refreshScopedModels(ctx: ExtensionContext, config: CatalogConfig): string | undefined {
	if (ctx.scopedModels.length === 0) return undefined;
	const entries = [...ctx.scopedModels];
	const identities = entries.map((entry) => scopedModelIdentity(entry));
	if (identities.some((value) => value === undefined)) {
		return "the scoped-model list has an unexpected shape";
	}
	const registry = ctx.modelRegistry as ExtensionContext["modelRegistry"] & {
		find?(provider: string, modelId: string): unknown;
	};
	if (typeof registry.find !== "function") return "the model registry exposes no lookup";
	const available = ctx.modelRegistry.getAvailable();
	const availableKeys = new Set(available.map((model) => `${model.provider}/${model.id}`));
	// A changed suffix leaves the old id absent from the catalog, so entries are
	// matched on the suffix-stripped id instead of the exact one.
	const pool = new Map<string, Array<{ provider: string; id: string }>>();
	for (const model of available) {
		const key = `${model.provider}\u0000${scopedBareId(model.id, config)}`;
		const list = pool.get(key);
		if (list) list.push(model);
		else pool.set(key, [model]);
	}
	let changed = 0;
	let dangling = 0;
	const next = entries.map((entry, index) => {
		const target = identities[index] as {
			provider: string;
			id: string;
			level: ThinkingLevelName | undefined;
		};
		if (availableKeys.has(`${target.provider}/${target.id}`)) return entry;
		const bare = scopedBareId(target.id, config);
		const candidates = pool.get(`${target.provider}\u0000${bare}`) ?? [];
		const model =
			candidates.find((candidate) => candidate.id === target.id) ?? candidates[0];
		if (!model) {
			dangling += 1;
			return entry;
		}
		const resolved = registry.find!(model.provider, model.id);
		if (!resolved || (entry as { model?: unknown }).model === resolved) return entry;
		changed += 1;
		return target.level === undefined
			? { model: resolved }
			: { model: resolved, thinkingLevel: target.level };
	});
	if (changed > 0) {
		// pi owns this array. It exposes the live `_scopedModels` reference, so
		// the new entries must replace the old ones IN that array; splices on a
		// copy would not be visible to the `/model` picker.
		const live = ctx.scopedModels as unknown as Array<(typeof entries)[number]>;
		live.splice(0, live.length, ...next);
	}
		if (dangling > 0) {
		return `${dangling} scoped-model entry(ies) have no match in the refreshed catalog`;
	}
	return undefined;
}

/** Show a start-up note, prefixed with the extension name. */
export function notifyStart(
	ctx: ExtensionContext,
	message: string,
	level: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) ctx.ui.notify(`nanogpt-catalog: ${message}`, level);
}
