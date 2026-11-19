import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// service_tier session guard
// ---------------------------------------------------------------------------

// Some nano-gpt routes reject an explicit service tier outright (the `:speed`
// route, and the bare ids of models whose default route is speed-like) with
// routing_preference_ambiguous_service_tier. The tier is only a preference, so
// drop it for the rest of the session instead of failing every later turn.
export const TIER_WARNING =
	"nano-gpt rejected service_tier: routing_preference_ambiguous_service_tier.\n" +
	"Pi will omit service_tier for the rest of this session.\n" +
	"Change the service tier or the model suffix in /nanogpt to restore it.";

export const tierGuard: { suppressed: boolean } = { suppressed: false };

/** Let service_tier reach the wire again, after a tier, suffix, or model change. */
export function clearTierSuppression(): void {
	tierGuard.suppressed = false;
}

/** Whether an error message is the nano-gpt service_tier routing conflict. */
export function isTierConflictMessage(errorMessage: unknown): boolean {
	if (typeof errorMessage !== "string") return false;
	return (
		errorMessage.includes("routing_preference_ambiguous_service_tier") ||
		(errorMessage.includes("speed_suffix") && errorMessage.includes("service_tier"))
	);
}

