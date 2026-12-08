/**
 * NanoGPT OAuth 2.0 login for the `nanogpt` provider.
 *
 * Authorization code with PKCE (S256). NanoGPT issues no refresh token: the
 * access token is an ordinary `sk-nano-...` API key with no expiry, and
 * `grant_type=refresh_token` answers 400 `unsupported_grant_type`. So
 * `refreshToken` returns the same key with a fresh `expires`. pi's built-in
 * `meta.js` does exactly this for its non-expiring minted key, and the
 * standard OAuth scheduler then keeps working with no bespoke machinery.
 *
 * The redirect URI differs per host. In the container it must be the tunnel
 * hostname, because a phone's loopback is not the server's loopback. Caddy
 * forwards that path to 127.0.0.1:8787 with no JWT and no forward-auth, since
 * a path-scoped Access application bypasses it. Override with
 * NANOGPT_OAUTH_REDIRECT_URI. The default is loopback, which is correct on a
 * workstation.
 *
 * The PKCE verifier lives in memory only. It is never logged and never
 * written to disk. The authorization code is inert without it.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { chmodSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_DIR } from "./config.js";

const AUTHORIZE_URL = "https://nano-gpt.com/oauth/authorize";
const TOKEN_URL = "https://nano-gpt.com/oauth/token";
const REGISTER_URL = "https://nano-gpt.com/oauth/register";
const REVOKE_URL = "https://nano-gpt.com/oauth/revoke";

/** NanoGPT enforces these server-side. A client cannot widen them. */
const SCOPES = "models.read api.use";
// Self-service client registration rejects any client_name containing the
// NanoGPT brand, so the label must not name the provider.
const CLIENT_NAME = "remote-pi";
const CLIENT_PATH = join(AGENT_DIR, "nanogpt-oauth-client.json");

/**
 * NanoGPT keys do not expire, so this is a scheduling interval rather than a
 * real lifetime. A day keeps the refresh path exercised without churn.
 */
const KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;

const LISTEN_HOST = "127.0.0.1";
// Default redirect URI host stays loopback whatever the bind address is, because
// the browser must reach a name it can resolve. `NANOGPT_OAUTH_REDIRECT_URI`
// overrides it in the container, where the callback arrives through the tunnel.
const LISTEN_BIND = process.env.NANOGPT_OAUTH_LISTEN_HOST ?? LISTEN_HOST;
const LISTEN_PORT = 8787;
const CALLBACK_PATH = "/nanogpt/callback";
const LOGIN_PATH = "/nanogpt/login";
const DEFAULT_REDIRECT_URI = `http://${LISTEN_HOST}:${LISTEN_PORT}${CALLBACK_PATH}`;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

/** Shapes mirrored from pi's internal OAuth types, which are not exported. */
export interface NanogptCredentials {
	refresh: string;
	access: string;
	expires: number;
	[key: string]: unknown;
}

interface AuthInfo {
	url: string;
	instructions?: string;
}

interface LoginCallbacks {
	onAuth(info: AuthInfo): void;
	onProgress?(message: string): void;
	onManualCodeInput?(): Promise<string>;
	signal?: AbortSignal;
}

interface StoredClient {
	client_id: string;
	redirect_uri: string;
}

function base64url(buffer: Buffer): string {
	return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pkcePair(): { verifier: string; challenge: string } {
	const verifier = base64url(randomBytes(64));
	const challenge = base64url(createHash("sha256").update(verifier).digest());
	return { verifier, challenge };
}

function redirectUri(): string {
	const configured = process.env.NANOGPT_OAUTH_REDIRECT_URI?.trim();
	const uri = configured && configured.length > 0 ? configured : DEFAULT_REDIRECT_URI;
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		throw new Error(`NANOGPT_OAUTH_REDIRECT_URI is not a valid URL: ${uri}`);
	}
	if (parsed.pathname !== CALLBACK_PATH) {
		throw new Error(
			`NANOGPT_OAUTH_REDIRECT_URI must end with ${CALLBACK_PATH}, got ${parsed.pathname}`,
		);
	}
	return uri;
}

async function loadClient(): Promise<StoredClient | undefined> {
	try {
		const raw = await readFile(CLIENT_PATH, "utf8");
		const parsed = JSON.parse(raw) as Partial<StoredClient>;
		if (typeof parsed.client_id === "string" && parsed.client_id.length > 0) {
			return { client_id: parsed.client_id, redirect_uri: String(parsed.redirect_uri ?? "") };
		}
	} catch {
		// Missing or unreadable: register a fresh client below.
	}
	return undefined;
}

async function saveClient(client: StoredClient): Promise<void> {
	await writeFile(CLIENT_PATH, `${JSON.stringify(client, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(CLIENT_PATH, 0o600);
	} catch {
		// Best effort: the file was created with mode 0600 already.
	}
}

/**
 * Reuse the stored client when its redirect matches, otherwise register one.
 * NanoGPT accepts dynamic registration with `token_endpoint_auth_method: none`,
 * so there is no client secret to keep.
 */
async function ensureClient(redirect: string, signal?: AbortSignal): Promise<string> {
	const stored = await loadClient();
	if (stored && stored.redirect_uri === redirect) return stored.client_id;

	const response = await fetch(REGISTER_URL, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({
			client_name: CLIENT_NAME,
			redirect_uris: [redirect],
			grant_types: ["authorization_code"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
		signal,
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(`NanoGPT client registration failed: HTTP ${response.status} ${detail}`.trim());
	}
	const body = (await response.json()) as { client_id?: unknown };
	if (typeof body.client_id !== "string" || body.client_id.length === 0) {
		throw new Error("NanoGPT client registration returned no client_id");
	}
	await saveClient({ client_id: body.client_id, redirect_uri: redirect });
	return body.client_id;
}

function respond(res: ServerResponse, status: number, message: string): void {
	res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
	res.end(
		`<!doctype html><meta charset="utf-8"><title>NanoGPT login</title>` +
			`<body style="font-family:system-ui;margin:3rem auto;max-width:32rem">` +
			`<p>${message}</p></body>`,
	);
}

/**
 * Bind the loopback listener and resolve once NanoGPT redirects back with a
 * matching `state`. Rejects on timeout, abort, or an error callback.
 */
function waitForCode(
	state: string,
	callbacks: LoginCallbacks,
	authorizeUrl: string,
): Promise<{ code: string; close: () => void }> {
	return new Promise((resolve, reject) => {
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", `http://${LISTEN_HOST}:${LISTEN_PORT}`);
			if (url.pathname === LOGIN_PATH) {
				// The authorize URL wraps past the terminal width, so it cannot be
				// read or copied out of a TUI. Serve it as a redirect instead: a
				// short link is all the user has to type.
				res.writeHead(302, { location: authorizeUrl });
				res.end();
				return;
			}
			if (url.pathname !== CALLBACK_PATH) {
				respond(res, 404, "Not found.");
				return;
			}
			const error = url.searchParams.get("error");
			if (error) {
				respond(res, 400, `Authorization failed: ${error}`);
				finish(new Error(`NanoGPT authorization failed: ${error}`));
				return;
			}
			const code = url.searchParams.get("code");
			const returned = url.searchParams.get("state");
			if (!code) {
				respond(res, 400, "Missing authorization code.");
				return;
			}
			if (returned !== state) {
				respond(res, 400, "State mismatch. Restart the login.");
				finish(new Error("NanoGPT OAuth state mismatch"));
				return;
			}
			respond(res, 200, "Signed in. You can close this tab and return to pi.");
			finish(undefined, code);
		});

		const timer = setTimeout(() => {
			finish(new Error("NanoGPT login timed out after 10 minutes"));
		}, LOGIN_TIMEOUT_MS);

		let settled = false;
		function finish(err?: Error, code?: string): void {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			callbacks.signal?.removeEventListener("abort", onAbort);
			server.close();
			if (err) reject(err);
			else resolve({ code: code as string, close: () => {} });
		}

		function onAbort(): void {
			finish(new Error("Login cancelled"));
		}
		callbacks.signal?.addEventListener("abort", onAbort, { once: true });

		server.on("error", (err) => {
			finish(
				new Error(
					`Cannot listen on ${LISTEN_HOST}:${LISTEN_PORT} (${err.message}). ` +
						"Stop whatever holds the port, or finish the login by pasting the code.",
				),
			);
		});
		server.listen(LISTEN_PORT, LISTEN_BIND);
	});
}

async function exchangeCode(
	code: string,
	verifier: string,
	clientId: string,
	redirect: string,
	signal?: AbortSignal,
): Promise<string> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			accept: "application/json",
		},
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			redirect_uri: redirect,
			code,
			code_verifier: verifier,
		}).toString(),
		signal,
	});
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`NanoGPT token exchange failed: HTTP ${response.status} ${text}`.trim());
	}
	let body: { access_token?: unknown };
	try {
		body = JSON.parse(text) as { access_token?: unknown };
	} catch {
		throw new Error("NanoGPT token exchange returned a non-JSON body");
	}
	if (typeof body.access_token !== "string" || body.access_token.length === 0) {
		throw new Error("NanoGPT token exchange returned no access_token");
	}
	return body.access_token;
}

/** Extract the authorization code from a pasted redirect URL or bare code. */
function codeFromInput(raw: string): string {
	const value = raw.trim();
	if (value.length === 0) throw new Error("No authorization code supplied");
	if (!value.includes("://") && !value.includes("?")) return value;
	const url = new URL(value);
	const code = url.searchParams.get("code");
	if (!code) throw new Error("The pasted URL carries no code parameter");
	return code;
}

export async function loginNanoGpt(callbacks: LoginCallbacks): Promise<NanogptCredentials> {
	const redirect = redirectUri();
	const shortUrl = redirect.endsWith(CALLBACK_PATH)
		? redirect.slice(0, -CALLBACK_PATH.length) + LOGIN_PATH
		: redirect;
	const clientId = await ensureClient(redirect, callbacks.signal);
	const { verifier, challenge } = pkcePair();
	const state = base64url(randomBytes(16));

	const authorize = new URL(AUTHORIZE_URL);
	authorize.searchParams.set("response_type", "code");
	authorize.searchParams.set("client_id", clientId);
	authorize.searchParams.set("redirect_uri", redirect);
	authorize.searchParams.set("scope", SCOPES);
	authorize.searchParams.set("state", state);
	authorize.searchParams.set("code_challenge", challenge);
	authorize.searchParams.set("code_challenge_method", "S256");

	const authorizeUrl = authorize.toString();

	callbacks.onAuth({
		url: authorizeUrl,
		instructions:
			"Open the URL and approve access. The consent screen sets the spend limit. " +
			"Leave the key expiry unset: the key does not expire unless you give it one. " +
			`While this login waits, ${shortUrl} redirects to it.`,
	});

	let code: string;
	try {
		const result = await waitForCode(state, callbacks, authorizeUrl);
		code = result.code;
	} catch (error) {
		// The listener could not bind, or nothing arrived. Fall back to a paste.
		if (!callbacks.onManualCodeInput) throw error;
		callbacks.onProgress?.("Waiting for the authorization code.");
		code = codeFromInput(await callbacks.onManualCodeInput());
	}

	callbacks.onProgress?.("Exchanging the authorization code.");
	const access = await exchangeCode(code, verifier, clientId, redirect, callbacks.signal);
	return { refresh: "", access, expires: Date.now() + KEY_LIFETIME_MS };
}

/**
 * NanoGPT has no refresh grant. Return the same key with a new interval so the
 * scheduler does not spin. A revoked key surfaces as a 401 on the next call,
 * which is the only signal available.
 */
export async function refreshNanoGptToken(
	credentials: NanogptCredentials,
	_signal: AbortSignal,
): Promise<NanogptCredentials> {
	return { ...credentials, expires: Date.now() + KEY_LIFETIME_MS };
}

export function getNanoGptApiKey(credentials: NanogptCredentials): string {
	return credentials.access;
}

/** Revoke the current key at NanoGPT. Not wired to a command yet. */
export async function revokeNanoGptKey(credentials: NanogptCredentials): Promise<void> {
	const client = await loadClient();
	if (!client) throw new Error("No registered NanoGPT client to revoke against");
	const response = await fetch(REVOKE_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			token: credentials.access,
			client_id: client.client_id,
		}).toString(),
	});
	if (!response.ok) {
		throw new Error(`NanoGPT revoke failed: HTTP ${response.status}`);
	}
}

export const NANOGPT_OAUTH = {
	name: "NanoGPT",
	login: loginNanoGpt,
	refreshToken: refreshNanoGptToken,
	getApiKey: getNanoGptApiKey,
};
