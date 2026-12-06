/**
 * NanoGPT provider extension for pi.
 *
 * Registers the `nanogpt` provider with a catalog-backed model list, the
 * `/nanogpt` configuration screens, the `/nanogpt-fix-this` diagnostic
 * command, and the request-size guard for images.
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ProviderModelConfig,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { readFile, writeFile } from "node:fs/promises";
import {
	CATALOG_URL,
	CUSTOM_SUFFIX_VALUE,
	canonicalModelId,
	getOverlayExactPatterns,
	PROVIDER,
	PROVIDER_API,
	PROVIDER_BASE_URL,
	PROVIDER_MODELS,
	ROUTING_SUFFIXES,
	SERVICE_TIERS,
	SETTINGS_PATH,
	anchorEnabledModels,
	asTier,
	describeConfig,
	isNanoGptModel,
	loadConfig,
	loadModelsJsonOverlay,
	normalizeConfig,
	saveConfig,
	type CatalogConfig,
	type NanoGptCatalogModel,
	type ServiceTier,
} from "./config.js";
import {
	FIX_THIS_ENTRY_TYPE,
	FIX_THIS_SETTINGS_HINT,
	FIX_THIS_TRIGGER,
	FIX_THIS_TRIGGER_TYPE,
	assistantText,
	clearFixThis,
	didLastTurnFail,
	extractFixThisAck,
	findFixThisAckInText,
	fixThisState,
	moveTriggerToEnd,
	notifyFixThis,
	recordFixThisDiagnostic,
	type FixThisAck,
	type SessionEntryLike,
} from "./fix-this.js";
import registerImageGuard from "./image-guard.js";
import { NANOGPT_OAUTH } from "./oauth.js";
import { clampContinuationLimit } from "./stop-gate.js";
import registerStopGuard from "./stop-guard.js";
import {
	applyDeepseekCompat,
	dedupeById,
	mapCatalogModel,
	merge,
	migrateProviderSuffixes,
	storedToConfig,
	withDefaultImageResize,
} from "./models.js";
import {
	catalogConfigSignature,
	notifyStart,
	readLastAppliedSignature,
	refreshNanogptModels,
	refreshScopedModels,
	writeLastAppliedSignature,
} from "./refresh.js";
import { normalizeSuffix } from "./suffixes.js";
import {
	TIER_WARNING,
	clearTierSuppression,
	isTierConflictMessage,
	tierGuard,
} from "./tier-guard.js";
import { editStringMap, searchableList, valueRows, type ListRow } from "./ui.js";

export default function (pi: ExtensionAPI) {
	// NanoGPT reports the output cap as `max_tokens` on some routes and
	// `max_output_tokens` on others. Pi core only maps the latter to a
	// length stop, so the former lands as a hard error. Rewrite it here
	// so the agent loop treats it as truncation and can continue.
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "error") return;
		const reason = message.rawStopReason ?? message.errorMessage ?? "";
		if (!reason.includes("max_tokens")) return;
		const rewritten = { ...message, stopReason: "length" as const, errorMessage: undefined };
		return { message: rewritten };
	});

	// nano-gpt reports the tier/suffix conflict on the assistant turn. Suppress
	// the tier from then on, and say so once.
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || tierGuard.suppressed) return;
		if (!isTierConflictMessage(message.errorMessage)) return;
		tierGuard.suppressed = true;
		if (ctx.hasUI) ctx.ui.notify(TIER_WARNING, "warning");
		else console.error(TIER_WARNING);
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER) return undefined;
		const payload = event.payload as { service_tier?: unknown; input?: unknown };
		if (!payload) return undefined;
		let changed = false;
		if (tierGuard.suppressed && "service_tier" in payload) {
			delete payload.service_tier;
			changed = true;
		}
		if (fixThisState.pending && moveTriggerToEnd(payload)) changed = true;
		return changed ? event.payload : undefined;
	});

	// nano-gpt reports the capture on the response object itself. Record the
	// first ID of a trigger and ignore later repeats of the same ID.
	pi.on("provider_stream_event", (event) => {
		if (event.provider !== PROVIDER) return;
		const ack = extractFixThisAck(event.data);
		if (!ack || ack.diagnosticId === fixThisState.lastDiagnosticId) return;
		recordFixThisDiagnostic(pi, ack);
	});

	// Fallback: read the ID from the assistant reply text, and tell the user
	// when nano-gpt did not capture the cycle at all.
	pi.on("message_end", (event, ctx) => {
		if (!fixThisState.pending) return;
		const message = event.message;
		if (message.role !== "assistant") return;
		fixThisState.pending = false;
		const ack = findFixThisAckInText(message.content);
		if (ack) {
			if (ack.diagnosticId !== fixThisState.lastDiagnosticId) recordFixThisDiagnostic(pi, ack);
			return;
		}
		if (fixThisState.lastDiagnosticId) return;
		if (message.stopReason === "error") {
			notifyFixThis(
				ctx,
				`nano-gpt diagnostics trigger failed: ${message.errorMessage ?? message.rawStopReason ?? "unknown error"}`,
				"error",
			);
			return;
		}
		// nano-gpt also answers without an ID when the previous cycle holds no
		// tool call. The settings hint below covers diagnostics being off.
		if (/tool-calling request/i.test(assistantText(message.content))) {
			notifyFixThis(
				ctx,
				"nano-gpt stored no capture: the previous cycle has no tool call. Run /nanogpt-fix-this right after a failed tool-calling turn.",
				"warning",
			);
			return;
		}
		notifyFixThis(
			ctx,
			`nano-gpt returned no diagnostic ID. Check that tool-calling diagnostics are on: ${FIX_THIS_SETTINGS_HINT}`,
			"warning",
		);
	});

	// The reorder window is the trigger turn only.
	pi.on("turn_end", () => {
		fixThisState.pending = false;
	});

	pi.on("agent_end", () => {
		fixThisState.pending = false;
	});

	// A new model may route somewhere that accepts the tier again, and a
	// session switch reloads extensions anyway.
	pi.on("model_select", () => {
		clearTierSuppression();
	});

	pi.on("session_shutdown", () => {
		clearTierSuppression();
		clearFixThis();
	});

	// Keep saved scoped-model patterns suffix-agnostic: when a new session
	// starts, rewrite exact nanogpt patterns in enabledModels as anchored
	// globs so Ctrl+S saves and later defaultSuffix changes keep resolving.
	pi.on("session_start", async (_event, ctx) => {
		clearFixThis();
		try {
			const raw: unknown = JSON.parse(await readFile(SETTINGS_PATH, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
			const settings = raw as Record<string, unknown>;
			const config = normalizeConfig(settings.nanogpt);
			let note: string | undefined;
			const migrated = migrateProviderSuffixes(config);
			if (migrated > 0) {
				await saveConfig(config);
				note = `moved ${migrated} provider suffix override(s) into the per-model provider list`;
			} else {
				const [next, changed] = anchorEnabledModels(
					settings.enabledModels,
					config,
					await getOverlayExactPatterns(config),
				);
				if (changed > 0) {
					settings.enabledModels = next;
					await writeFile(SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
					note = `anchored ${changed} enabledModels pattern(s)`;
				}
			}
			const signature = catalogConfigSignature(config);
			const previous = await readLastAppliedSignature();
			if (signature === previous) {
				if (note) notifyStart(ctx, note, "info");
				return;
			}
			// `/reload` re-reads settings.json but never refreshes the model
			// registry, and the `/model` picker's scoped view holds the model
			// objects pi resolved at startup. Refresh first, then re-point the
			// scoped list at the models the refresh published.
			const result = await ctx.modelRegistry.refresh({
				providers: [PROVIDER],
				allowNetwork: true,
			});
			const error = result.errors?.get(PROVIDER);
			if (error) {
				notifyStart(ctx, `${note ? `${note}; ` : ""}model list refresh failed: ${error.message}`, "error");
				return;
			}
			await writeLastAppliedSignature(signature);
			const scopedError = refreshScopedModels(ctx, config);
			if (scopedError) {
				notifyStart(
					ctx,
					`${note ? `${note}; ` : ""}the /model scoped list was left unchanged (${scopedError})`,
					"warning",
				);
				return;
			}
			notifyStart(ctx, note ?? "model list refreshed", "info");
		} catch {
			// settings.json missing or unreadable: nothing to normalize
		}
	});

	pi.registerProvider(PROVIDER, {
		// OAuth only. NanoGPT's access token is an ordinary `sk-nano-...` API key
		// scoped server-side, so there is no apiKey here and none in models.json:
		// `composeApiKeyAuth` returns undefined only when no rawKey resolves, and
		// that is what makes the OAuth auth the single registered method.
		oauth: NANOGPT_OAUTH,
		baseUrl: PROVIDER_BASE_URL,
		api: PROVIDER_API,
		models: PROVIDER_MODELS,
		refreshModels: async (context) => {
			const [overlay, config] = await Promise.all([loadModelsJsonOverlay(), loadConfig()]);

			// Offline or cache-only initialization: use the persisted catalog.
			if (!context.allowNetwork || context.signal.aborted) {
				const stored = (context.stored?.models ?? [])
					.map((m) => storedToConfig(m, config))
					.filter((m): m is ProviderModelConfig => m !== undefined);
				return dedupeById(merge(stored, overlay, config))
					.map((m) => applyDeepseekCompat(m, config))
					.map(withDefaultImageResize);
			}

			const response = await fetch(CATALOG_URL, {
				signal: context.signal,
				headers: { accept: "application/json" },
			});
			if (!response.ok) {
				throw new Error(`NanoGPT catalog fetch failed: HTTP ${response.status}`);
			}
			const data = (await response.json()) as { data?: NanoGptCatalogModel[] };
			if (context.signal.aborted) {
				return dedupeById(merge([], overlay, config))
					.map((m) => applyDeepseekCompat(m, config))
					.map(withDefaultImageResize);
			}

			const catalog = (data?.data ?? [])
				.map((m) => mapCatalogModel(m, config))
				.filter((m): m is ProviderModelConfig => m !== undefined);
			if (catalog.length === 0) {
				throw new Error("NanoGPT catalog returned no usable chat models");
			}
			const merged = dedupeById(merge(catalog, overlay, config))
				.map((m) => applyDeepseekCompat(m, config))
				.map(withDefaultImageResize);

			// Persist the merged catalog for offline startup. pi types a stored
			// model as requiring a concrete `baseUrl`, but this provider registers
			// none: pi composes the endpoint from the `models.json` entry for
			// "nanogpt", and the persisted copies are read back through
			// `storedToConfig`, which ignores `baseUrl`. The cast records that.
			await context.publish({
				persist: {
					models: merged.map((m) => ({
						...m,
						type: "chat" as const,
						provider: PROVIDER,
						api: "openai-responses",
					})),
					checkedAt: Date.now(),
				},
			} as Parameters<typeof context.publish>[0]);
			return merged;
		},
	});

	pi.registerCommand("nanogpt", {
		description: "Configure NanoGPT model suffix and service-tier defaults",
		handler: async (_args, ctx) => {
			let config = await loadConfig();
			const migrated = migrateProviderSuffixes(config);
			if (migrated > 0) await saveConfig(config);
			if (!ctx.hasUI) {
				console.log(describeConfig(config));
				return;
			}
			// Any saved change may resolve the tier conflict, so let the tier
			// reach the wire again from the next request on. The catalog model ids
			// carry the suffix, so refresh them too and report the real result.
			// Record the applied configuration, so the next session_start does not
			// refresh again and a later /reload still re-points the scoped list.
			const save = async (label: string): Promise<void> => {
				await saveConfig(config);
				clearTierSuppression();
				await writeLastAppliedSignature(catalogConfigSignature(config));
				ctx.ui.notify(`${label} — ${await refreshNanogptModels(ctx)}`, "info");
			};
			if (migrated > 0) {
				// `saveConfig` already ran above. The migration changed the
				// effective configuration, so the tier may reach the wire again.
				clearTierSuppression();
				await writeLastAppliedSignature(catalogConfigSignature(config));
				ctx.ui.notify(
					`moved ${migrated} provider suffix override(s) into the per-model provider list — ${await refreshNanogptModels(ctx)}`,
					"info",
				);
			}
			while (true) {
				const choice = await ctx.ui.select("NanoGPT defaults", [
					`Default suffix: ${config.defaultSuffix || "(none)"}`,
					`Service tier: ${config.serviceTier}`,
					`DeepSeek compat: ${config.deepseekCompat ? "on" : "off"}`,
					`Stop guard: ${config.stopGuard.enabled ? "on" : "off"}`,
					`Stop guard decider: ${config.stopGuard.model}`,
					`Stop guard limit: ${config.stopGuard.maxContinuations}`,
					`Per-model suffixes (${Object.keys(config.modelSuffixes).length})`,
					`Provider overrides (${Object.keys(config.modelProviderSuffixes).length})`,
					`Per-model service tiers (${Object.keys(config.modelServiceTiers).length})`,
					"Done",
				]);
				if (!choice || choice === "Done") return;

				if (choice.startsWith("Default suffix:")) {
					const rows: ListRow[] = [
						{ value: "", label: "(none)", detail: "no suffix" },
						...valueRows(ROUTING_SUFFIXES),
						{ value: CUSTOM_SUFFIX_VALUE, label: "Custom…", detail: "type any suffix" },
					];
					const picked = await searchableList(ctx, "Default model suffix", rows);
					if (picked === undefined) continue;
					const value = picked === CUSTOM_SUFFIX_VALUE
						? await ctx.ui.input("Suffix (empty clears)", config.defaultSuffix)
						: picked;
					if (value === undefined) continue;
					config.defaultSuffix = normalizeSuffix(value);
					await save(`defaultSuffix: ${config.defaultSuffix || "(none)"}`);
				} else if (choice.startsWith("Service tier:")) {
					const picked = await ctx.ui.select("Default service tier", [...SERVICE_TIERS]);
					if (!picked) continue;
					config.serviceTier = picked as ServiceTier;
					await save(`serviceTier: ${config.serviceTier}`);
				} else if (choice.startsWith("DeepSeek compat:")) {
					config.deepseekCompat = !config.deepseekCompat;
					await save(`deepseekCompat: ${config.deepseekCompat ? "on" : "off"}`);
				} else if (choice.startsWith("Stop guard:")) {
					config.stopGuard.enabled = !config.stopGuard.enabled;
					await save(`stopGuard.enabled: ${config.stopGuard.enabled ? "on" : "off"}`);
				} else if (choice.startsWith("Stop guard decider:")) {
					const value = await ctx.ui.input("Stop guard decider model", config.stopGuard.model);
					if (value === undefined || !value.trim()) continue;
					config.stopGuard.model = value.trim();
					await save(`stopGuard.model: ${config.stopGuard.model}`);
				} else if (choice.startsWith("Stop guard limit:")) {
					const value = await ctx.ui.input(
						"Stop guard continuation limit (1-500)",
						String(config.stopGuard.maxContinuations),
					);
					if (value === undefined) continue;
					config.stopGuard.maxContinuations = clampContinuationLimit(Number(value.trim()));
					await save(`stopGuard.maxContinuations: ${config.stopGuard.maxContinuations}`);
				} else if (choice.startsWith("Per-model suffixes")) {
					config.modelSuffixes = await editStringMap(
						ctx,
						config,
						config.modelSuffixes,
						"Per-model suffixes",
						"suffix",
					);
					await save("modelSuffixes updated");
				} else if (choice.startsWith("Provider overrides")) {
					config.modelProviderSuffixes = await editStringMap(
						ctx,
						config,
						config.modelProviderSuffixes,
						"Provider overrides",
						"provider",
					);
					await save("modelProviderSuffixes updated");
				} else if (choice.startsWith("Per-model service tiers")) {
					const tierChoice = await editStringMap(
						ctx,
						config,
						config.modelServiceTiers,
						"Per-model service tiers",
						"tier",
					);
					const validated: Record<string, ServiceTier> = {};
					for (const [key, value] of Object.entries(tierChoice)) {
						const tier = asTier(value);
						if (tier) validated[key] = tier;
						else ctx.ui.notify(`Ignored invalid tier "${value}" for ${key}`, "warning");
					}
					config.modelServiceTiers = validated;
					await save("modelServiceTiers updated");
				}
			}
		},
	});

	// Render the captured diagnostic ID in the transcript. Custom entries are
	// not part of the model context.
	pi.registerEntryRenderer(FIX_THIS_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = (entry.data ?? {}) as FixThisAck & { at?: string };
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.bold("nano-gpt diagnostics")} ${data.diagnosticId ?? "(no id)"}`));
		const details = [
			data.expiresAt ? `expires ${data.expiresAt}` : undefined,
			typeof data.retentionDays === "number" ? `retention ${data.retentionDays} days` : undefined,
			data.at ? `captured ${data.at}` : undefined,
		]
			.filter((value): value is string => value !== undefined)
			.join(" · ");
		if (details) box.addChild(new Text(theme.fg("dim", details)));
		if (expanded) box.addChild(new Text(theme.fg("dim", JSON.stringify(data, null, 2))));
		return box;
	});

	pi.registerCommand("nanogpt-fix-this", {
		description: "Submit the nano-gpt tool-calling diagnostics trigger for the previous turn",
		handler: async (_args, ctx) => {
			if (!isNanoGptModel(ctx.model)) {
				notifyFixThis(ctx, "The active model is not a nano-gpt model.", "warning");
				return;
			}
			if (!ctx.isIdle()) {
				notifyFixThis(ctx, "Wait for the current turn to finish, then run /nanogpt-fix-this again.", "warning");
				return;
			}
			const branch = ctx.sessionManager.getBranch() as unknown as ReadonlyArray<SessionEntryLike>;
			if (ctx.hasUI && !didLastTurnFail(branch)) {
				const confirmed = await ctx.ui.confirm(
					"Submit nano-gpt diagnostics trigger?",
					"The previous turn did not fail. nano-gpt captures the previous request/response cycle, so the capture may hold the wrong cycle. Submit anyway?",
				);
				if (!confirmed) return;
			}
			// A custom message (not a typed user message) keeps the compactor
			// boundary note out of this turn, so the trigger stays the last
			// client message, which is what nano-gpt requires.
			fixThisState.pending = true;
			pi.sendMessage(
				{
					customType: FIX_THIS_TRIGGER_TYPE,
					content: FIX_THIS_TRIGGER,
					display: true,
					details: { trigger: FIX_THIS_TRIGGER },
				},
				{ triggerTurn: true },
			);
		},
	});

	// The stop guard reads the settled run only, so its position here does not
	// matter. The image guard stays last, so the byte-adding hooks above run
	// before it drops or resizes image blocks.
	registerStopGuard(pi);
	registerImageGuard(pi);
}
