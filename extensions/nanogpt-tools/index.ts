/**
 * NanoGPT tools: let the agent call any NanoGPT REST route directly, and ask
 * a decisions model for a typed answer.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BASE_URL, DEFAULT_DECISION_MODEL, REQUEST_TIMEOUT_MS } from "./config.js";
import { rawAnswers, readAnswers, questionNames } from "./decisions.js";
import { postJson, requestJson } from "./http.js";

/** Short names for the routes the agent asks for most often. */
const ROUTE_SUGAR: Record<string, string> = {
	"weekly/usage": "/subscription/usage",
	"weekly/cost": "/usage",
};

const DESCRIPTION =
	"Call a NanoGPT REST route with the configured API key. " +
	`Paths are relative to ${BASE_URL}, for example "usage" or "chat/completions". ` +
	'Sugar: "weekly/usage" expands to /subscription/usage and "weekly/cost" expands to /usage.';

const DECIDE_DESCRIPTION =
	"Ask a NanoGPT decisions model for a typed answer to one or more named questions. " +
	"Returns one value per question: a choice gives its chosen label, a score gives its rubric value, " +
	"and a noul gives its yes-or-no probability. The full raw answers are also returned, so a choice " +
	"keeps its probabilities, and a score keeps its probabilities and legend. " +
	"Each question has a type and instructions. A choice needs a criteria object of label to description. " +
	"A score needs an ordered criteria array of 2 to 10 rubric levels. A noul takes optional criteria.true " +
	`and criteria.false descriptions. The default model is ${DEFAULT_DECISION_MODEL}.`;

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
		annotations: { openWorldHint: true },
		async execute(_toolCallId, params, signal) {
			const route = ROUTE_SUGAR[params.path.trim()] ?? params.path;
			const result = await requestJson(params.method, route, {
				baseUrl: BASE_URL,
				timeoutMs: REQUEST_TIMEOUT_MS,
				body: params.body,
				signal,
			});
			const body =
				result === undefined ? "" : typeof result === "string" ? result : JSON.stringify(result, null, 2);
			const text = body.trim() ? body : "(empty response body)";
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});

	pi.registerTool({
		name: "nanogpt_decide",
		label: "NanoGPT Decide",
		description: DECIDE_DESCRIPTION,
		parameters: Type.Object({
			model: Type.Optional(
				Type.String({ description: `Decisions model. Defaults to ${DEFAULT_DECISION_MODEL}.` }),
			),
			state: Type.String({ description: "Context the decision applies to. Keep it relevant and minimal." }),
			questions: Type.Record(Type.String(), Type.Unknown(), {
				description:
					"Named questions. Each value has a type (choice, score or noul), instructions, and criteria.",
			}),
		}),
		annotations: { openWorldHint: true },
		async execute(_toolCallId, params, signal) {
			const model = params.model?.trim() || DEFAULT_DECISION_MODEL;
			const names = questionNames(params.questions as Record<string, unknown> | undefined);
			const response = await postJson<unknown>("/decisions", {
				baseUrl: BASE_URL,
				timeoutMs: REQUEST_TIMEOUT_MS,
				body: { model, state: params.state, questions: params.questions },
				signal,
			});
			const answers = readAnswers(response, names);
			const raw = rawAnswers(response);
			return {
				content: [{ type: "text" as const, text: JSON.stringify({ model, answers, rawAnswers: raw }, null, 2) }],
				details: { model, answers, rawAnswers: raw },
			};
		},
	});
}
