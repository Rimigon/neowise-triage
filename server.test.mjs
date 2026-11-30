import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp, MODEL_TIMEOUT_MS } from "./server.mjs";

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

function postOnNewConnection(payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const agent = new http.Agent({ keepAlive: false });
    const request = http.request(`${baseUrl}/api/triage`, {
      method: "POST",
      agent,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        agent.destroy();
        try {
          resolve({
            status: response.statusCode,
            data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", (error) => {
      agent.destroy();
      reject(error);
    });
    request.end(body);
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

test("rejects oversized request bodies", async () => {
  const response = await post({ text: "a".repeat(70_000) });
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

test("returns all allowed topics", async () => {
  for (const [text, topic] of [["Доставка", "delivery"], ["Цена?", "pricing"], ["Привет", "other"]]) {
    const response = await post({ text });
    assert.equal(response.status, 200, text);
    const data = await response.json();
    assert.equal(data.status, "ready", text);
    assert.equal(data.topic, topic, text);
    assert.ok(data.draft.trim().length > 0, text);
  }
});

test("falls back to manual review when the model fails", async () => {
  const response = await post({ text: "[error]" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
});

test("falls back to manual review on timeout", async () => {
  assert.equal(MODEL_TIMEOUT_MS, 300);
  const startedAt = Date.now();
  const response = await post({ text: "[timeout]" });
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
  assert.ok(elapsed >= MODEL_TIMEOUT_MS - 50, `timeout fired too early: ${elapsed}ms`);
  assert.ok(elapsed < MODEL_TIMEOUT_MS + 200, `timeout did not cut the 1200ms model call: ${elapsed}ms`);
});

test("keeps a timeout and a successful request independent", async () => {
  const slowPromise = postOnNewConnection({ text: "[timeout]" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const fastStartedAt = Date.now();
  let fastElapsed = 0;
  const fastPromise = postOnNewConnection({ text: "Доставка" }).then((result) => {
    fastElapsed = Date.now() - fastStartedAt;
    return result;
  });
  const [slow, fast] = await Promise.all([slowPromise, fastPromise]);

  assert.equal(slow.status, 200);
  assert.deepEqual(slow.data, { status: "manual_review", topic: null, draft: null });

  assert.equal(fast.status, 200);
  assert.equal(fast.data.status, "ready");
  assert.equal(fast.data.topic, "delivery");
  assert.ok(fast.data.draft.trim().length > 0);
  assert.ok(fastElapsed < 200, `fast request waited for the slow one: ${fastElapsed}ms`);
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
