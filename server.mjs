import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const MODEL_TIMEOUT_MS = 300;
const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function parseTriageRequest(raw) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (typeof payload.text !== "string" || payload.text.trim() === "") return null;
  return payload.text;
}

function parseModelResult(raw) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (!ALLOWED_TOPICS.has(payload.topic)) return null;
  if (typeof payload.draft !== "string" || payload.draft.trim() === "") return null;
  return { topic: payload.topic, draft: payload.draft };
}

async function classifyWithTimeout(text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("model_timeout"));
    }, MODEL_TIMEOUT_MS);
  });

  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function handleTriage(request, response) {
  const text = parseTriageRequest(await readBody(request));
  if (text === null) {
    return json(response, 400, { status: "invalid_input" });
  }

  let raw;
  try {
    raw = await classifyWithTimeout(text);
  } catch {
    return json(response, 200, { status: "manual_review", topic: null, draft: null });
  }

  const result = parseModelResult(raw);
  if (!result) {
    return json(response, 200, { status: "manual_review", topic: null, draft: null });
  }
  return json(response, 200, { status: "ready", ...result });
}

export function createApp() {
  return createServer(async (request, response) => {
    if (request.method === "GET" && (request.url === "/" || request.url === "/index.html")) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch {
      if (!response.headersSent) {
        json(response, 500, { status: "server_error" });
      } else {
        response.end();
      }
    }
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, "127.0.0.1");
}
