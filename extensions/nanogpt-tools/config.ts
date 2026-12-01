/**
 * Shared constants for the NanoGPT tools.
 */

/** Root of the NanoGPT REST API. Tool paths are relative to this URL. */
export const BASE_URL = "https://nano-gpt.com/api/v1";

/** Model used for typed decisions. */
export const DEFAULT_DECISION_MODEL = "typesafe/jev-latest";

/** Time limit for one HTTP request. */
export const REQUEST_TIMEOUT_MS = 60_000;
