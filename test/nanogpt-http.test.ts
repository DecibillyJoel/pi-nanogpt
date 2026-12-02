import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { apiPath, isRetryable, requestJson } from "../extensions/nanogpt-tools/http.ts";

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

test("requestJson rejects a GET request that carries a body", async () => {
  await assert.rejects(
    requestJson("GET", "usage", { baseUrl: "http://127.0.0.1:9", timeoutMs: 1_000, body: { a: 1 } }),
    /method "GET" cannot carry a body/,
  );
});

test("requestJson stops the request when the tool signal aborts", async () => {
  process.env.NANOGPT_API_KEY = "test-key";
  const server = createServer(() => {
    // Hold the answer open so only the signal can end the request.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const controller = new AbortController();
  try {
    const pending = requestJson("GET", "slow", {
      baseUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  } finally {
    server.closeAllConnections();
    server.close();
    delete process.env.NANOGPT_API_KEY;
  }
});
