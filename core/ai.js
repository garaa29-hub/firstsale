// AI text generation through any OpenAI-compatible chat completions API.
// Set AI_API_KEY (and optionally AI_BASE_URL, AI_MODEL) on the server.
import { ApiError } from "./errors.js";

const DEFAULT_BASE = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";

export function isAiConfigured(env) {
  return !!(env.AI_API_KEY || "").trim();
}

export async function callAi(env, opts) {
  const key = (env.AI_API_KEY || "").trim();
  if (!key) {
    throw new ApiError(503, "ai_not_configured", "AI is not connected yet. The owner must add AI_API_KEY on the server.");
  }
  const base = (env.AI_BASE_URL || DEFAULT_BASE).trim().replace(/\/+$/, "");
  const model = (env.AI_MODEL || DEFAULT_MODEL).trim();
  const messages = [{ role: "system", content: opts.system }];
  (opts.history || []).forEach(function (m) {
    messages.push({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.text || m.content || "") });
  });
  messages.push({ role: "user", content: opts.user });

  let res;
  try {
    res = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: model, messages: messages, temperature: 0.6, max_tokens: opts.maxTokens || 1400 })
    });
  } catch (e) {
    throw new ApiError(502, "ai_unreachable", "Could not reach the AI service. Try again.");
  }
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (!res.ok) {
    const msg = (data.error && data.error.message) || "AI service error";
    throw new ApiError(502, "ai_error", "AI service error: " + msg);
  }
  const content =
    data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new ApiError(502, "ai_empty", "The AI returned an empty answer. Try again.");
  return String(content);
}

export function parseJson(text) {
  let s = String(text || "").trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    return obj && typeof obj === "object" ? obj : null;
  } catch (e) {
    return null;
  }
}

export async function callAiJson(env, opts) {
  const text = await callAi(env, opts);
  return parseJson(text);
}
