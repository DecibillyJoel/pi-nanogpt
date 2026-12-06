/**
 * HTTP helpers for the NanoGPT tools. Every export here is side-effect free,
 * so the test runner can load this module without an extension host.
 *
 * The module imports no other file of this package on purpose: `node --test`
 * loads this file by stripping types, and it cannot follow the `.js` specifiers
 * that `tsconfig.json` requires for the other modules. The caller passes the base
 * URL and the timeout from `config.ts`. The one package import below is a bare
 * specifier, which node resolves normally.
 */
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROVIDER_ID = "nanogpt";
const KEY_NAME = "NANOGPT_API_KEY";
const API_ENV_PATH = join(homedir(), ".pi", "agent", "api.env");

/** An HTTP method this client sends. */
export type HttpMethod = "GET" | "POST";

/** One request to a route below a base URL. */
export interface RequestOptions {
	/** Root URL that the route is appended to. */
	baseUrl: string;
	/** Time limit for the request, in milliseconds. */
	timeoutMs: number;
	/** JSON body for a POST request. */
	body?: unknown;
	/** Cancel signal of the tool call. The request stops when this or the timeout fires. */
	signal?: AbortSignal;
}

/** Read one environment variable without node types. */
function envValue(name: string): string | undefined {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.[name];
}

/** Normalize a route so it starts with exactly one slash. */
export function apiPath(path: string): string {
	const trimmed = path.trim();
	const slashed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
	return slashed.replace(/^\/+/, "/");
}

/** A 429 or a 5xx answer may succeed on a retry. */
export function isRetryable(status: number): boolean {
	return status === 429 || (status >= 500 && status <= 599);
}

/** Read the key pi stored for this provider, from `~/.pi/agent/auth.json`. */
function storedApiKey(): string | undefined {
	try {
		const credential = readStoredCredential(PROVIDER_ID);
		if (!credential) return undefined;
		const value = credential.type === "api_key" ? credential.key : credential.access;
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** Read the stored credential, then the environment, then `~/.pi/agent/api.env`. */
export function resolveApiKey(): string | undefined {
	const stored = storedApiKey();
	if (stored) return stored;
	const direct = envValue(KEY_NAME)?.trim();
	if (direct) return direct;
	try {
		const text = readFileSync(API_ENV_PATH, "utf8");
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

/** Send one request and return its JSON body. */
export async function requestJson<T>(method: HttpMethod, path: string, options: RequestOptions): Promise<T> {
	if (method === "GET" && options.body !== undefined) {
		throw new Error('method "GET" cannot carry a body. Use "POST" or omit body.');
	}
	const key = resolveApiKey();
	if (!key) {
		throw new Error(
			`No NanoGPT credential. Run "pi auth login nanogpt", or set ${KEY_NAME} in the environment or ${API_ENV_PATH}.`,
		);
	}
	const headers: Record<string, string> = {
		authorization: `Bearer ${key}`,
		accept: "application/json",
	};
	if (options.body !== undefined) headers["content-type"] = "application/json";
	const response = await fetch(`${options.baseUrl}${apiPath(path)}`, {
		method,
		headers,
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
		signal:
			options.signal === undefined
				? AbortSignal.timeout(options.timeoutMs)
				: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]),
	});
	const text = await response.text();
	if (!response.ok) {
		const reason = isRetryable(response.status) ? " (temporary failure, not retried)" : "";
		throw new Error(`NanoGPT ${method} ${path} failed with ${response.status}${reason}: ${text}`);
	}
	if (!text.trim()) return undefined as T;
	return JSON.parse(text) as T;
}

/** POST one JSON body and return the JSON answer. */
export function postJson<T>(path: string, options: RequestOptions): Promise<T> {
	return requestJson<T>("POST", path, options);
}
