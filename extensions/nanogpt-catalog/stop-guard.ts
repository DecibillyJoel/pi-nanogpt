/**
 * Stop guard: when a run settles on a plain text message while the task looks
 * unfinished, ask Jev once and continue the run inside the same turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_DIR, loadConfig } from "./config.js";
import { lastAssistantMessage, notifyFixThis, type SessionEntryLike } from "./fix-this.js";
import {
	clampContinuationLimit,
	INTENTIONAL_STOP_THRESHOLD,
	readsIntentionalStop,
	STOP_GUARD_QUESTION,
	textStop,
} from "./stop-gate.js";

/** Custom message type of the nudge. */
export const STOP_GUARD_CUSTOM_TYPE = "nanogpt-stop-guard";

/** The nudge the model sees when the guard continues the run. */
export const STOP_GUARD_NUDGE =
	"You stopped without a tool call and the task looks unfinished. Continue now. " +
	"If the task is really complete, reply with ✅ and no tool call.";

/** The extra prompt rule that makes the complete mark reachable. */
export const STOP_GUARD_GUIDELINE = "End the turn with ✅ when the task is complete. Never send ✅ while work remains.";

export const DECISIONS_URL = "https://api.nano-gpt.com/api/v1/decisions";

const KEY_NAME = "NANOGPT_API_KEY";
const API_ENV_PATH = join(AGENT_DIR, "api.env");
const JUDGE_TIMEOUT_MS = 15_000;
const STATE_LIMIT = 4000;

let continuations = 0;
let warned = false;

/** Read one environment variable without node types. */
function envValue(name: string): string | undefined {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.[name];
}

/** Read the key pi stored for this provider, from `~/.pi/agent/auth.json`. */
function storedApiKey(): string | undefined {
	try {
		const credential = readStoredCredential("nanogpt");
		if (!credential) return undefined;
		const value = credential.type === "api_key" ? credential.key : credential.access;
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** Read the stored credential, then the environment, then `~/.pi/agent/api.env`. */
export async function resolveApiKey(): Promise<string | undefined> {
	const stored = storedApiKey();
	if (stored) return stored;
	const direct = envValue(KEY_NAME)?.trim();
	if (direct) return direct;
	try {
		const text = await readFile(API_ENV_PATH, "utf8");
		for (const line of text.split("\n")) {
			if (!line.startsWith(`${KEY_NAME}=`)) continue;
			const value = line.slice(KEY_NAME.length + 1).trim();
			if (value) return value;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** Ask Jev for the probability that the model meant to stop. */
export async function judgeStop(text: string, key: string, model: string): Promise<number | undefined> {
	const body = {
		model,
		state: text.slice(0, STATE_LIMIT),
		questions: { intentional_stop: { type: "noul", instructions: STOP_GUARD_QUESTION } },
	};
	try {
		const response = await fetch(DECISIONS_URL, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${key}`, accept: "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(JUDGE_TIMEOUT_MS),
		});
		if (!response.ok) return undefined;
		return readsIntentionalStop(await response.json());
	} catch {
		return undefined;
	}
}

/** Report a guard problem once per session. */
function warnOnce(ctx: ExtensionContext, text: string): void {
	if (warned) return;
	warned = true;
	notifyFixThis(ctx, text, "info");
}

export default function registerStopGuard(pi: ExtensionAPI): void {
	pi.on("before_agent_start", async (event, ctx) => {
		continuations = 0;
		const config = await loadConfig();
		if (!config.stopGuard.enabled) return;
		if (ctx.model?.provider !== "nanogpt") return;
		event.systemPromptOptions.promptGuidelines.push(STOP_GUARD_GUIDELINE);
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		const config = await loadConfig();
		if (!config.stopGuard.enabled) return;
		if (ctx.model?.provider !== "nanogpt") return;
		const limit = clampContinuationLimit(config.stopGuard.maxContinuations);
		if (continuations >= limit) return;
		const entries = event.context.contextEntries as unknown as ReadonlyArray<SessionEntryLike>;
		const gate = textStop(lastAssistantMessage(entries));
		if (!gate.judge) return;
		const key = await resolveApiKey();
		if (!key) {
			warnOnce(
				ctx,
				'Stop guard is idle: no NanoGPT credential. Run "pi auth login nanogpt", or set NANOGPT_API_KEY in the environment or ~/.pi/agent/api.env.',
			);
			return;
		}
		const probability = await judgeStop(gate.text, key, config.stopGuard.model);
		if (probability === undefined) return;
		if (probability >= INTENTIONAL_STOP_THRESHOLD) return;
		continuations += 1;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: STOP_GUARD_CUSTOM_TYPE,
					content: STOP_GUARD_NUDGE,
					display: true,
				},
			],
			continue: true,
		};
	});
}
