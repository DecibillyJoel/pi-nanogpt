/**
 * Interactive list widgets and the /nanogpt configuration screens.
 */
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	Input,
	SelectList,
	Spacer,
	Text,
	fuzzyFilter,
	getKeybindings,
	type SelectItem,
	type SelectListTheme,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	CUSTOM_MODEL_ID,
	CUSTOM_PROVIDER_VALUE,
	CUSTOM_SUFFIX_VALUE,
	DEFAULT_PROVIDER_SUFFIXES,
	LIST_VISIBLE_ROWS,
	PROVIDER,
	ROUTING_SUFFIXES,
	SERVICE_TIERS,
	asTier,
	canonicalModelId,
	getOverlayExactPatterns,
	loadModelsJsonOverlay,
	stripSuffixes,
	type CatalogConfig,
	type ModelEntry,
	type ServiceTier,
} from "./config.js";
import { canonicalOverrideKey } from "./models.js";
import {
	discoverProviderSuffixes,
	getCanonicalModels,
	normalizeSuffix,
} from "./suffixes.js";

/**
 * A row in a searchable list. `value` is returned on select, `label` is the
 * primary column, and `detail` is the dim description column.
 */
export interface ListRow {
	value: string;
	label: string;
	detail?: string;
}

export function selectListTheme(theme: Theme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("muted", text),
		noMatch: (text) => theme.fg("warning", text),
	};
}

/**
 * `SelectList` filters by prefix, which hides `:autoloops` from the query
 * "auto". Match fuzzy over the value and label instead, and fall back to the
 * detail text only when nothing matches those.
 */
export class FuzzySelectList extends SelectList {
	setFilter(filter: string): void {
		const self = this as unknown as {
			items: SelectItem[];
			filteredItems: SelectItem[];
			selectedIndex: number;
		};
		const trimmed = filter.trim();
		const text = (item: SelectItem, withDetail: boolean) =>
			`${item.value} ${item.label}${withDetail ? ` ${item.description ?? ""}` : ""}`;
		if (!trimmed) {
			self.filteredItems = [...self.items];
		} else {
			// Match the value and label first. The detail column carries
			// generic text on some lists ("nano-gpt routing provider"), which
			// would otherwise make almost every row match any query.
			const primary = fuzzyFilter(self.items, trimmed, (item) => text(item, false));
			self.filteredItems = primary.length > 0
				? primary
				: fuzzyFilter(self.items, trimmed, (item) => text(item, true));
		}
		self.selectedIndex = 0;
	}
}

/**
 * Bounded, searchable list rendered like the native /model selector: a
 * bounded number of visible rows, fuzzy type-to-search, scrolling with a
 * position indicator, and mouse wheel support.
 */
export class SearchableListComponent extends Container {
	/**
	 * PageUp/PageDown must reach the list instead of scrolling the transcript.
	 * The focused component owns viewport input only when it opts in, which
	 * `SelectList` does for itself but not for the container that holds it.
	 */
	capturesViewportInput = true;
	private listTui: TUI;
	private list: FuzzySelectList;
	private searchInput: Input;
	private listFocused = false;

	constructor(
		tui: TUI,
		theme: Theme,
		title: string,
		rows: ListRow[],
		done: (value: string | undefined) => void,
		footer = "type to search · ↑↓ navigate · enter select · esc cancel",
	) {
		super();
		this.listTui = tui;
		this.searchInput = new Input({ placeholder: "Type to search…" });
		this.list = new FuzzySelectList(
			rows.map((row) => ({ value: row.value, label: row.label, description: row.detail })),
			LIST_VISIBLE_ROWS,
			selectListTheme(theme),
			{ minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 72 },
		);
		this.list.onSelect = (item) => done(item.value);
		this.list.onCancel = () => done(undefined);

		this.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", `  ${footer}`), 0, 0));
		this.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

		this.list.setFilter("");
	}

	get focused(): boolean {
		return this.listFocused;
	}

	set focused(value: boolean) {
		this.listFocused = value;
		this.searchInput.focused = value;
	}

	handleInput(keyData: string): void {
		const keybindings = getKeybindings();
		const navigation =
			keybindings.matches(keyData, "tui.select.up") ||
			keybindings.matches(keyData, "tui.select.down") ||
			keybindings.matches(keyData, "tui.select.pageUp") ||
			keybindings.matches(keyData, "tui.select.pageDown") ||
			keybindings.matches(keyData, "tui.select.confirm") ||
			keybindings.matches(keyData, "tui.select.cancel");
		if (navigation) {
			this.list.handleInput(keyData);
		} else {
			this.searchInput.handleInput(keyData);
			this.list.setFilter(this.searchInput.getValue());
		}
		this.listTui.requestRender();
	}
}

/** Run the bounded searchable list and return the chosen value, or undefined. */
export async function searchableList(
	ctx: ExtensionCommandContext,
	title: string,
	rows: ListRow[],
	footer?: string,
): Promise<string | undefined> {
	// ctx.ui.custom needs a real terminal, so RPC and print modes fall back to
	// the plain dialog. Without this the menus silently do nothing there.
	if (ctx.mode !== "tui") {
		const options = rows.map((row) => row.label);
		const picked = await ctx.ui.select(title, options);
		if (picked === undefined) return undefined;
		const index = options.indexOf(picked);
		return index < 0 ? picked : rows[index].value;
	}
	return ctx.ui.custom<string | undefined>(
		(tui, theme, _keybindings, done) =>
			new SearchableListComponent(tui, theme, title, rows, done, footer),
	);
}

/** Plain rows for literal option values. */
export function valueRows(values: readonly string[]): ListRow[] {
	return values.map((value) => ({ value, label: value }));
}

/** Show the bounded searchable model picker and return the selected entry. */
export async function selectModel(
	ctx: ExtensionCommandContext,
	config: CatalogConfig,
): Promise<ModelEntry | undefined> {
	const models = await getCanonicalModels(ctx, config);
	const rows: ListRow[] = [
		...models.map((entry) => ({
			value: entry.id,
			label: entry.id,
			detail: `${PROVIDER} · ${entry.name ?? entry.id}`,
		})),
		{ value: CUSTOM_MODEL_ID, label: "Custom ID…", detail: "enter a model ID manually" },
	];
	const picked = await searchableList(ctx, "Select NanoGPT model", rows);
	if (picked === undefined) return undefined;
	if (picked === CUSTOM_MODEL_ID) {
		return { id: CUSTOM_MODEL_ID, name: "Enter a model ID manually" };
	}
	return models.find((entry) => entry.id === picked) ?? { id: picked, name: "custom" };
}

/**
 * The providers a model offers, discovered live. Falls back to the known seed
 * suffixes when the model is not provider-selection capable.
 */
export async function providerRows(
	ctx: ExtensionCommandContext,
	config: CatalogConfig,
	key: string,
): Promise<ListRow[]> {
	const id = key.startsWith(`${PROVIDER}/`) ? key.slice(PROVIDER.length + 1) : key;
	const discovered = await discoverProviderSuffixes(stripSuffixes(id, config));
	if (discovered.length === 0) {
		ctx.ui.notify(
			`nano-gpt reported no selectable providers for ${id}; showing the known list`,
			"warning",
		);
	}
	const values =
		discovered.length > 0
			? discovered
			: [...new Set([...config.providerSuffixes, ...DEFAULT_PROVIDER_SUFFIXES])];
	return [
		{ value: "", label: "(none)", detail: "remove the provider override" },
		...values.map((value) => ({
			value,
			label: value.replace(/^:/, ""),
			detail: "nano-gpt routing provider",
		})),
		{ value: CUSTOM_PROVIDER_VALUE, label: "Custom…", detail: "type a provider id" },
	];
}

/**
 * Pick the override value for the selected model. Suffixes and providers are
 * separate settings: provider pins come from the live per-model provider list,
 * and the suffix list holds only routing suffixes.
 *
 * Returns undefined to cancel, "" to clear the override, or the new value.
 */
export async function pickOverrideValue(
	ctx: ExtensionCommandContext,
	config: CatalogConfig,
	kind: "suffix" | "provider" | "tier",
	entry: ModelEntry,
	key: string,
	currentValue: string | undefined,
): Promise<string | undefined> {
	const current = currentValue ? ` (currently ${currentValue})` : "";

	if (kind === "suffix") {
		const rows: ListRow[] = [
			{ value: "", label: "(none)", detail: "remove the suffix override" },
			...valueRows(ROUTING_SUFFIXES),
			{ value: CUSTOM_SUFFIX_VALUE, label: "Custom…", detail: "type any suffix" },
		];
		const picked = await searchableList(ctx, `Suffix for ${key}${current}`, rows);
		if (picked === undefined) return undefined;
		if (picked === "") return "";
		if (picked === CUSTOM_SUFFIX_VALUE) {
			const entered = await ctx.ui.input("Suffix (empty clears)", currentValue);
			if (entered === undefined) return undefined;
			return normalizeSuffix(entered);
		}
		return normalizeSuffix(picked);
	}

	if (kind === "provider") {
		const rows = await providerRows(ctx, config, key);
		const picked = await searchableList(ctx, `Provider for ${key}${current}`, rows);
		if (picked === undefined) return undefined;
		if (picked === "") return "";
		if (picked === CUSTOM_PROVIDER_VALUE) {
			const entered = await ctx.ui.input(
				"Provider id (without the colon)",
				currentValue?.replace(/^:/, "") ?? "",
			);
			if (entered === undefined) return undefined;
			return normalizeSuffix(entered);
		}
		return picked;
	}

	// Service tier: only offer tiers this model advertises. Manual ids have no
	// catalog metadata, so offer every configurable tier for those.
	const supported = (
		entry.id === CUSTOM_MODEL_ID
			? SERVICE_TIERS.filter((t) => t !== "auto")
			: (entry.supportedTiers ?? []).filter((t): t is ServiceTier => asTier(t) !== undefined && t !== "auto")
	) as ServiceTier[];
	if (supported.length === 0) {
		ctx.ui.notify(`${key} does not advertise any supported service tiers`, "warning");
		return undefined;
	}
	const title = `Service tier for ${key}${currentValue ? ` (currently ${currentValue})` : ""}`;
	const picked = await ctx.ui.select(title, ["auto (use default)", ...supported]);
	if (!picked) return undefined;
	if (picked.startsWith("auto")) return "";
	return picked;
}



export async function editStringMap(
	ctx: ExtensionCommandContext,
	config: CatalogConfig,
	current: Record<string, string>,
	title: string,
	kind: "suffix" | "provider" | "tier",
): Promise<Record<string, string>> {
	const map = { ...current };
	const addValue = "__list_add__";
	const doneValue = "__list_done__";
	while (true) {
		const rows: ListRow[] = [
			...Object.entries(map).map(([key, value]) => ({
				value: key,
				label: `${key} = ${value}`,
				detail: "select to remove",
			})),
			{ value: addValue, label: "Add…", detail: "pick a model and a value" },
			{ value: doneValue, label: "Done", detail: "close this list" },
		];
		const choice = await searchableList(ctx, title, rows);
		if (choice === undefined || choice === doneValue) return map;
		if (choice === addValue) {
			const picked = await selectModel(ctx, config);
			if (!picked) continue;
			let entry: ModelEntry;
			if (picked.id === CUSTOM_MODEL_ID) {
				const entered = await ctx.ui.input("Model (nanogpt/<id> or <id>)");
				if (!entered?.trim()) continue;
				entry = { id: entered.trim(), name: "custom" };
			} else {
				entry = picked;
			}
			// Store the canonical key. A picked id carries its directive suffix
			// (for example "...:autoloops"), and the per-model lookups key on the
			// bare catalog id, so a raw key would only match after a migration.
			const rawKey = entry.id.startsWith(`${PROVIDER}/`) ? entry.id : `${PROVIDER}/${entry.id}`;
			const key = canonicalOverrideKey(config, rawKey);
			const value = await pickOverrideValue(ctx, config, kind, entry, key, map[key]);
			if (value === undefined) continue;
			if (value === "") delete map[key];
			else map[key] = value;
			continue;
		}
		// Existing entry: clear it on selection.
		const confirm = await ctx.ui.confirm("Remove override?", `${choice} = ${map[choice]}`);
		if (confirm) delete map[choice];
	}
}
