/**
 * NanoGPT tools: let the agent call any NanoGPT REST route directly.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BASE_URL, REQUEST_TIMEOUT_MS } from "./config.js";
import { requestJson } from "./http.js";

/** Short names for the routes the agent asks for most often. */
const ROUTE_SUGAR: Record<string, string> = {
	"weekly/usage": "/subscription/usage",
	"weekly/cost": "/usage",
};

const DESCRIPTION =
	"Call a NanoGPT REST route with the configured API key. " +
	`Paths are relative to ${BASE_URL}, for example "usage" or "chat/completions". ` +
	'Sugar: "weekly/usage" expands to /subscription/usage and "weekly/cost" expands to /usage.';

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "nanogpt_request",
		label: "NanoGPT Request",
		description: DESCRIPTION,
		parameters: Type.Object({
			method: Type.Union([Type.Literal("GET"), Type.Literal("POST")], {
				description: "HTTP method. Use GET for reads and POST for writes.",
			}),
			path: Type.String({
				description: "Route relative to the NanoGPT base URL. A leading slash is optional.",
			}),
			body: Type.Optional(Type.Unknown({ description: "JSON body for a POST request." })),
		}),
		exposure: "deferred",
		annotations: { openWorldHint: true },
		async execute(_toolCallId, params) {
			const route = ROUTE_SUGAR[params.path.trim()] ?? params.path;
			const result = await requestJson(params.method, route, {
				baseUrl: BASE_URL,
				timeoutMs: REQUEST_TIMEOUT_MS,
				body: params.body,
			});
			const text =
				result === undefined ? "" : typeof result === "string" ? result : JSON.stringify(result, null, 2);
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});
}
