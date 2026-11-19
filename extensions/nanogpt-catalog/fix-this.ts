/**
 * /nanogpt-fix-this: ask nano-gpt for a diagnostic capture of the failed turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------

/**
 * The exact phrase nano-gpt accepts as a diagnostics trigger. nano-gpt stores
 * a capture of the previous request/response cycle only when this text is the
 * last client message of the request, alone. See
 * https://docs.nano-gpt.com/api-reference/miscellaneous/tool-calling-diagnostics
 */
export const FIX_THIS_TRIGGER = "nanogpt fix this";

/** Custom message type of the trigger itself (a real turn, visible in the TUI). */
export const FIX_THIS_TRIGGER_TYPE = "nanogpt-fix-this-trigger";

/** Session entry type of a capture result. TUI-only, never sent to the model. */
export const FIX_THIS_ENTRY_TYPE = "nanogpt-fix-this";

export const FIX_THIS_DIAGNOSTIC_ID = /tcd_[0-9a-z-]+/i;
export const FIX_THIS_SETTINGS_HINT = "nano-gpt.com/settings#privacy--analytics";

// nano-gpt needs the trigger as the last client message. A note or a message
// appended by another extension after the trigger hides it from nano-gpt, so
// the trigger is re-appended to the end of the payload while it is pending.
export const fixThisState: { pending: boolean; lastDiagnosticId: string | undefined } = {
	pending: false,
	lastDiagnosticId: undefined,
};

/** The capture result nano-gpt reports for the previous cycle. */
export interface FixThisAck {
	diagnosticId: string;
	expiresAt?: string;
	retentionDays?: number;
}

/** Clear the pending trigger and the last recorded diagnostic ID. */
export function clearFixThis(): void {
	fixThisState.pending = false;
	fixThisState.lastDiagnosticId = undefined;
}

/** Read the structured diagnostics field from a stream event or response body. */
export function extractFixThisAck(data: unknown): FixThisAck | undefined {
	if (!data || typeof data !== "object") return undefined;
	const event = data as { nanogpt_diagnostic?: unknown; response?: unknown };
	const nested =
		event.response && typeof event.response === "object"
			? (event.response as { nanogpt_diagnostic?: unknown }).nanogpt_diagnostic
			: undefined;
	const raw = (nested ?? event.nanogpt_diagnostic) as
		| { captured?: unknown; diagnosticId?: unknown; expiresAt?: unknown; retentionDays?: unknown }
		| undefined;
	if (!raw || typeof raw !== "object" || raw.captured !== true) return undefined;
	const diagnosticId = typeof raw.diagnosticId === "string" ? raw.diagnosticId : undefined;
	if (!diagnosticId) return undefined;
	return {
		diagnosticId,
		expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : undefined,
		retentionDays: typeof raw.retentionDays === "number" ? raw.retentionDays : undefined,
	};
}

/** Fallback: nano-gpt also prints the ID in the assistant reply text. */
export function findFixThisAckInText(content: unknown): FixThisAck | undefined {
	const text = assistantText(content);
	const match = FIX_THIS_DIAGNOSTIC_ID.exec(text);
	if (match) return { diagnosticId: match[0] };
	return undefined;
}

/** Concatenated text blocks of an assistant message, for reply sniffing. */
export function assistantText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = (block as { text?: unknown }).text;
		if (typeof value === "string") text += `${value}\n`;
	}
	return text;
}

export interface SessionEntryLike {
	type?: string;
	message?: unknown;
}

export interface AssistantMessageLike {
	role?: string;
	stopReason?: string;
	rawStopReason?: string;
	errorMessage?: string;
}

/** The most recent assistant message on the active branch, if there is one. */
export function lastAssistantMessage(entries: ReadonlyArray<SessionEntryLike>): AssistantMessageLike | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		const message = entry.message as AssistantMessageLike | undefined;
		if (!message || message.role !== "assistant") continue;
		return message;
	}
	return undefined;
}

/** Whether the previous turn failed, which is the capture worth submitting. */
export function didLastTurnFail(entries: ReadonlyArray<SessionEntryLike>): boolean {
	const message = lastAssistantMessage(entries);
	if (!message) return false;
	if (message.stopReason === "error" || message.stopReason === "aborted") return true;
	if (message.rawStopReason === "failed") return true;
	return typeof message.errorMessage === "string" && message.errorMessage.length > 0;
}

/**
 * Move the trigger user item to the end of the request input when another
 * message landed after it. Mutates the payload and reports whether it changed.
 */
export function moveTriggerToEnd(payload: { input?: unknown }): boolean {
	const input = payload.input;
	if (!Array.isArray(input) || input.length === 0) return false;
	let found = -1;
	for (let index = input.length - 1; index >= 0; index -= 1) {
		const item = input[index] as { role?: unknown; content?: unknown } | undefined;
		if (!item || item.role !== "user" || !Array.isArray(item.content)) continue;
		const first = item.content[0] as { type?: unknown; text?: unknown } | undefined;
		if (first?.type === "input_text" && first.text === FIX_THIS_TRIGGER) {
			found = index;
			break;
		}
	}
	if (found < 0 || found === input.length - 1) return false;
	const [item] = input.splice(found, 1);
	input.push(item);
	return true;
}

/** Persist a captured diagnostic ID as a TUI-only session entry. */
export function recordFixThisDiagnostic(pi: ExtensionAPI, ack: FixThisAck): void {
	fixThisState.lastDiagnosticId = ack.diagnosticId;
	fixThisState.pending = false;
	pi.appendEntry(FIX_THIS_ENTRY_TYPE, { ...ack, at: new Date().toISOString() });
}

/** Report command or capture trouble with or without a UI. */
export function notifyFixThis(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else console.error(text);
}

