/**
 * Typed decisions for the NanoGPT tools. A decision request carries a state
 * and one or more named questions. Each question has a type: `choice`,
 * `score` or `noul`. The answer to each question holds one number.
 *
 * The module imports no other file on purpose: `node --test` loads this file
 * by stripping types, and it cannot follow the `.js` specifiers that
 * `tsconfig.json` requires for the other modules.
 */

/** Criteria for a choice question: option label to description. */
export type ChoiceCriteria = Record<string, string>;

/** Criteria for a noul question: optional descriptions of the two sides. */
export interface NoulCriteria {
	true?: string;
	false?: string;
}

/** One question in a decision request. */
export interface DecisionQuestion {
	type: "choice" | "score" | "noul";
	instructions: string;
	criteria?: ChoiceCriteria | string[] | NoulCriteria;
}

/** Build a question that picks one option from a labelled set. */
export function choiceQuestion(instructions: string, criteria: ChoiceCriteria): DecisionQuestion {
	return { type: "choice", instructions, criteria };
}

/** Build a question that rates on an ordered rubric, from low to high. */
export function scoreQuestion(instructions: string, criteria: string[]): DecisionQuestion {
	return { type: "score", instructions, criteria };
}

/** Build a yes-or-no question. */
export function noulQuestion(instructions: string, criteria?: NoulCriteria): DecisionQuestion {
	if (criteria === undefined) return { type: "noul", instructions };
	return { type: "noul", instructions, criteria };
}

/** True when a value is a usable number. */
function isNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * Read the number that answers one question. A `score` and a `noul` answer
 * carry it under the field named after the question type. A `choice` answer
 * carries only a confidence, so that field answers the question.
 */
function answerNumber(answer: unknown): number | undefined {
	if (typeof answer !== "object" || answer === null) return undefined;
	const fields = answer as Record<string, unknown>;
	const typed = fields.type;
	if (typeof typed === "string" && isNumber(fields[typed])) return fields[typed] as number;
	if (isNumber(fields.confidence)) return fields.confidence;
	return undefined;
}

/**
 * Read the raw answer object of every question from a decision response.
 * The raw answer holds the chosen label of a choice question, and the
 * probabilities and legend that `readAnswers` discards. Returns an empty
 * map when the response has no answers.
 */
export function rawAnswers(response: unknown): Record<string, unknown> {
	const answers =
		typeof response === "object" && response !== null
			? (response as { answers?: unknown }).answers
			: undefined;
	return typeof answers === "object" && answers !== null ? (answers as Record<string, unknown>) : {};
}

/**
 * Read one number per named question from a decision response.
 * Throws `missing answer: <name>` when a question has no number.
 */
export function readAnswers(response: unknown, names: string[]): Record<string, number> {
	const entries = rawAnswers(response);
	const result: Record<string, number> = {};
	for (const name of names) {
		const value = answerNumber(entries[name]);
		if (value === undefined) throw new Error(`missing answer: ${name}`);
		result[name] = value;
	}
	return result;
}
