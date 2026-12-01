import { test } from "node:test";
import assert from "node:assert/strict";
import { apiPath, isRetryable } from "../extensions/nanogpt-tools/http.ts";

test("apiPath keeps a leading slash and strips a duplicate", () => {
  assert.equal(apiPath("/v1/chat/completions"), "/v1/chat/completions");
  assert.equal(apiPath("v1/chat/completions"), "/v1/chat/completions");
});

test("isRetryable accepts 429 and 5xx only", () => {
  assert.equal(isRetryable(429), true);
  assert.equal(isRetryable(500), true);
  assert.equal(isRetryable(503), true);
  assert.equal(isRetryable(400), false);
  assert.equal(isRetryable(401), false);
});
