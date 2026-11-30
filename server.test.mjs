import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./server.mjs";

let server;
let baseUrl;

before(async () => {
  server = createApp();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

function post(payload, { raw = false } = {}) {
  return fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? payload : JSON.stringify(payload),
  });
}

test("serves the page", async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Входящие заявки/);
});

test("rejects empty, missing and non-string text", async () => {
  for (const payload of [{}, { text: "" }, { text: "   " }, { text: 42 }, { text: null }, { text: [] }, null]) {
    const response = await post(payload);
    assert.equal(response.status, 400, `payload: ${JSON.stringify(payload)}`);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  }
});

test("rejects malformed JSON", async () => {
  const response = await post('{"text":', { raw: true });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { status: "invalid_input" });
});

test("returns a ready result for a valid model response", async () => {
  const response = await post({ text: "Когда будет доставка?" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, "ready");
  assert.equal(data.topic, "delivery");
  assert.equal(typeof data.draft, "string");
  assert.ok(data.draft.trim().length > 0);
});

test("falls back to manual review when the model fails", async () => {
  const response = await post({ text: "[error]" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
});

test("falls back to manual review on timeout", async () => {
  const startedAt = Date.now();
  const response = await post({ text: "[timeout]" });
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
  assert.ok(elapsed >= 250, `timeout fired too early: ${elapsed}ms`);
  assert.ok(elapsed < 1100, `timeout did not cut the 1200ms model call: ${elapsed}ms`);
});

test("keeps a timeout and a successful request independent", async () => {
  const [slow, fast] = await Promise.all([
    post({ text: "[timeout]" }),
    post({ text: "Доставка" }),
  ]);

  assert.equal(slow.status, 200);
  assert.deepEqual(await slow.json(), { status: "manual_review", topic: null, draft: null });

  assert.equal(fast.status, 200);
  const data = await fast.json();
  assert.equal(data.status, "ready");
  assert.equal(data.topic, "delivery");
  assert.ok(data.draft.trim().length > 0);
});

test("falls back to manual review on invalid model output", async () => {
  for (const text of ["[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    const response = await post({ text });
    assert.equal(response.status, 200, `text: ${text}`);
    assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
  }
});

test("returns 404 for unknown routes", async () => {
  const response = await fetch(`${baseUrl}/unknown`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { status: "not_found" });
});
