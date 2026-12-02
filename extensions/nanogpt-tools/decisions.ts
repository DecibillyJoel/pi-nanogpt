/**
 * Typed decisions for the NanoGPT tools. A decision request carries a state
 * and one or more named questions. Each question has a type: `choice`,
 * `score` or `noul`. A `choice` answer holds the chosen label. A `score` and
 * a `noul` answer hold a number.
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

/** True when a value answers a question: a finite number or a non-empty string. */
function isAnswerValue(value: unknown): value is number | string {
	return isNumber(value) || (typeof value === "string" && value.length > 0);
}

/** The question types this module reads. */
const KNOWN_TYPES = new Set(["choice", "score", "noul"]);

/**
 * Read the value that answers one question. A `score` and a `noul` answer
 * carry a number under the field named after the question type. A `choice`
 * answer carries its label as a string under `choice`. A typed answer whose
 * typed field is missing falls back to the confidence. An answer with no type,
 * or with an unknown type, holds no value: a bare confidence is not an answer.
 */
function answerValue(answer: unknown): number | string | undefined {
	if (typeof answer !== "object" || answer === null) return undefined;
	const fields = answer as Record<string, unknown>;
	const typed = fields.type;
	if (typeof typed !== "string" || !KNOWN_TYPES.has(typed)) return undefined;
	const value = fields[typed];
	if (isAnswerValue(value)) return value;
	if (isNumber(fields.confidence)) return fields.confidence;
	return undefined;
}

/**
 * Read the raw answer object of every question from a decision response.
 * The raw answer holds the probabilities and the legend that `readAnswers`
 * discards. Returns an empty map when the response has no answers.
 */
export function rawAnswers(response: unknown): Record<string, unknown> {
	const answers =
		typeof response === "object" && response !== null
			? (response as { answers?: unknown }).answers
			: undefined;
	return typeof answers === "object" && answers !== null ? (answers as Record<string, unknown>) : {};
}

/**
 * Read the names of the questions in a decision request. Throws when the map
 * holds no question, so the caller sends no empty request.
 */
export function questionNames(questions: Record<string, unknown> | undefined): string[] {
	const names = Object.keys(questions ?? {});
	if (names.length === 0) throw new Error("questions must hold at least one named question.");
	return names;
}

/**
 * Read one value per named question from a decision response. A choice gives
 * its chosen label, and a score and a noul give a number.
 * Throws `missing answer: <name>` when a question has no value.
 */
export function readAnswers(response: unknown, names: string[]): Record<string, number | string> {
	const entries = rawAnswers(response);
	const result: Record<string, number | string> = {};
	for (const name of names) {
		const value = answerValue(entries[name]);
		if (value === undefined) throw new Error(`missing answer: ${name}`);
		result[name] = value;
	}
	return result;
}
