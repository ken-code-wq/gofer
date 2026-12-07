/**
 * The "brain": the models for the jobs SubQ Snap can't do (it only picks options): planning goals
 * step by step, answering questions, filling forms, rewriting follow-ups.
 *
 * Several providers at once, each with its own key in .env:
 *   GROQ_API_KEY        Groq: GPT-OSS 120B / 20B (text, very fast), Qwen 3.8 27B (reads screenshots)
 *   GEMINI_API_KEY      Google Gemini Flash-Lite (reads screenshots; BRAIN_MODELS sets the order)
 *   ZAI_API_KEY         Z.ai GLM 5.3 Flash (reads screenshots)
 *   DEEPSEEK_API_KEY    DeepSeek (text)
 *   OPENROUTER_API_KEY  OpenRouter (OPENROUTER_MODEL, default z-ai/glm-5.3-flash)
 *   BRAIN_PROVIDER + BRAIN_API_KEY (+ BRAIN_MODEL / BRAIN_BASE_URL / BRAIN_VISION): the older single
 *   provider setting, still honoured and tried first.
 *
 * "Auto" picks per job: with a screenshot, models that can read it come first; text-only jobs go
 * to the fastest text model. You can pin one model instead (setPreferred); the rest stay as
 * fallbacks. A model that hits a rate limit rests for as long as the provider says (Retry-After),
 * so a busy model hands the next request to another one instead of failing.
 * Every answer is a JSON object matching the caller's schema.
 */

import fs from "node:fs";
import path from "node:path";
import { brainCost, record, checkLimit } from "./usage.js";
import { DATA_DIR } from "./store.js";

const TIMEOUT_MS = Number(process.env.BRAIN_TIMEOUT_MS) || 12000; // per attempt; a healthy call takes ~0.5-3 s

export const GEMINI_MODELS = (process.env.BRAIN_MODELS || "gemini-3.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash-lite")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
export const BRAIN_MODELS = GEMINI_MODELS; // (older name)

// Groq's reasoning models think a little ("low"); Qwen answers straight away ("none").
const GROQ = "https://api.groq.com/openai/v1";
export const PROVIDERS = {
  groq: {
    label: "Groq",
    env: "GROQ_API_KEY",
    keyUrl: "https://console.groq.com/keys",
    models: () => [
      { model: "openai/gpt-oss-120b", label: "GPT-OSS 120B", baseURL: GROQ, fast: true, vision: false, strength: "strong", json: "json_object", extra: { reasoning_effort: "low" } },
      { model: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B", baseURL: GROQ, fast: true, vision: true, strength: "normal", json: "json_object", extra: { reasoning_effort: "none" } },
      { model: "openai/gpt-oss-20b", label: "GPT-OSS 20B", baseURL: GROQ, fast: true, vision: false, strength: "light", json: "json_object", extra: { reasoning_effort: "low" } },
    ],
  },
  gemini: {
    label: "Google Gemini",
    env: "GEMINI_API_KEY",
    keyUrl: "https://aistudio.google.com/apikey",
    models: () => GEMINI_MODELS.map((m) => ({ kind: "gemini", model: m, label: m.replace(/^gemini-/, "Gemini ").replace(/-flash-lite$/, " Flash-Lite").replace(/-flash$/, " Flash"), vision: true })),
  },
  zai: {
    label: "Z.ai",
    env: "ZAI_API_KEY",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    // GLM 5.3 Flash is a vision model: Z.ai only offers response_format for text models, so JSON is asked for in the prompt.
    models: () => [{ model: "glm-5.3-flash", label: "GLM 5.3 Flash", baseURL: "https://api.z.ai/api/paas/v4", vision: true, strength: "normal", json: "prompt", extra: { thinking: { type: "disabled" } } }],
  },
  deepseek: {
    label: "DeepSeek",
    env: "DEEPSEEK_API_KEY",
    keyUrl: "https://platform.deepseek.com/api_keys",
    baseURL: "https://api.deepseek.com",
    models: () => [
      { model: "deepseek-chat", label: "DeepSeek Chat", baseURL: "https://api.deepseek.com", vision: false, strength: "normal", json: "json_object" },
      { model: "deepseek-reasoner", label: "DeepSeek Reasoner", baseURL: "https://api.deepseek.com", vision: false, strength: "strong", json: "json_object" },
    ],
  },
  openrouter: {
    label: "OpenRouter",
    env: "OPENROUTER_API_KEY",
    keyUrl: "https://openrouter.ai/settings/keys",
    baseURL: "https://openrouter.ai/api/v1",
    models: () => {
      const m = process.env.OPENROUTER_MODEL || "z-ai/glm-5.3-flash";
      return [{ model: m, label: m.split("/").pop(), baseURL: "https://openrouter.ai/api/v1", vision: process.env.OPENROUTER_VISION ? process.env.OPENROUTER_VISION === "1" : true, json: "json_schema" }];
    },
  },
};

// The older single-provider setting (BRAIN_PROVIDER + BRAIN_API_KEY).
const PRESETS = {
  zai: { baseURL: "https://api.z.ai/api/paas/v4", model: "glm-5.3-flash", vision: true, json: "prompt", extra: { thinking: { type: "disabled" } } },
  deepseek: { baseURL: "https://api.deepseek.com", model: "deepseek-chat", vision: false, json: "json_object" },
  openrouter: { baseURL: "https://openrouter.ai/api/v1", model: "z-ai/glm-5.3-flash", vision: true, json: "json_schema" },
  groq: { baseURL: GROQ, model: "openai/gpt-oss-120b", vision: false, json: "json_object", extra: { reasoning_effort: "low" } },
  custom: { baseURL: "", model: "", vision: false, json: "json_object" },
};

/** The provider set with BRAIN_PROVIDER / BRAIN_API_KEY, or null. */
export function primaryProvider() {
  const name = (process.env.BRAIN_PROVIDER || "").toLowerCase();
  const key = process.env.BRAIN_API_KEY;
  if (!name || !key || !PRESETS[name]) return null;
  const p = PRESETS[name];
  const vision = process.env.BRAIN_VISION ? process.env.BRAIN_VISION === "1" : p.vision;
  const baseURL = (process.env.BRAIN_BASE_URL || p.baseURL).replace(/\/+$/, "");
  const model = process.env.BRAIN_MODEL || p.model;
  if (!baseURL || !model) return null;
  return { kind: "openai", provider: name, name, id: `${name}:${model}`, label: model, baseURL, model, key, vision, json: process.env.BRAIN_JSON || p.json, extra: p.extra || {} };
}

/** Every model there's a key for, in Auto order (built-ins + user-added custom models). */
export function allModels() {
  const out = [];
  const p = primaryProvider();
  if (p) out.push(p);
  const custom = loadPrefs().customModels || [];
  for (const [name, prov] of Object.entries(PROVIDERS)) {
    const key = process.env[prov.env];
    if (!key) continue;
    for (const m of prov.models()) {
      const id = `${name}:${m.model}`;
      if (out.some((c) => c.id === id)) continue;
      out.push({ kind: "openai", extra: {}, ...m, provider: name, id, key });
    }
    for (const cm of custom.filter((x) => x.provider === name && x.model)) {
      const id = `${name}:${cm.model}`;
      if (out.some((c) => c.id === id)) continue;
      const base = providerDefaults(name, cm.model);
      out.push({ ...base, ...cm, provider: name, id, key, custom: true });
    }
  }
  return out;
}

function providerDefaults(name, model) {
  if (name === "gemini") {
    return { kind: "gemini", model, label: prettyModelLabel(model), vision: true, extra: {} };
  }
  const baseURLs = {
    groq: GROQ,
    zai: "https://api.z.ai/api/paas/v4",
    deepseek: "https://api.deepseek.com",
    openrouter: "https://openrouter.ai/api/v1",
  };
  return {
    kind: "openai",
    model,
    label: prettyModelLabel(model),
    baseURL: baseURLs[name] || "",
    fast: name === "groq",
    vision: name === "openrouter" || /vision|vl|gemini|claude|gpt-4o|gpt-5|glm-/i.test(model),
    json: name === "zai" ? "prompt" : name === "openrouter" ? "json_schema" : "json_object",
    extra: {},
  };
}

function prettyModelLabel(model) {
  const short = String(model || "").split("/").pop();
  return short
    .replace(/^gemini-/, "Gemini ")
    .replace(/-flash-lite$/i, " Flash-Lite")
    .replace(/-flash$/i, " Flash")
    .replace(/-pro$/i, " Pro");
}

export function hasBrain() {
  return allModels().length > 0;
}

// ── how much muscle a step needs ───────────────────────────────

const STRENGTH = { strong: 0, normal: 1, light: 2 };

/**
 * "strong" | "normal" | "light". A small model picks the next button on a simple page as well as a
 * big one, and the free tiers are the scarce thing, so strength is matched to the step rather than
 * spending the best model on every click. BRAIN_STRONG_MODELS overrides it: a comma-separated list of
 * model ids or name fragments to treat as strong, or "off" to turn routing off entirely.
 */
export function strengthOf(c) {
  const forced = String(process.env.BRAIN_STRONG_MODELS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (forced.includes("off")) return c.strength || "normal";
  if (forced.some((f) => c.id.includes(f) || String(c.model).includes(f))) return "strong";
  if (c.strength) return c.strength;
  const m = String(c.model || "");
  if (/-lite$/i.test(m)) return "light";
  if (/(?:^|[-/])(?:120b|pro|large|max)$|-pro-|-large-/i.test(m)) return "strong";
  // only Gemini's plain Flash is a big model; other providers call their small one "flash" too
  if (/^gemini-/.test(m) && /-flash$/i.test(m)) return "strong";
  return "normal";
}

// ── the model you picked ("auto" = choose per job) & custom models ─────────────

const PREFS = () => path.join(DATA_DIR, "brain.json");
let prefsCache = null;
function loadPrefs() {
  if (prefsCache) return prefsCache;
  try {
    const d = JSON.parse(fs.readFileSync(PREFS(), "utf8"));
    prefsCache = { preferred: d.preferred || "auto", customModels: Array.isArray(d.customModels) ? d.customModels : [] };
  } catch {
    prefsCache = { preferred: "auto", customModels: [] };
  }
  return prefsCache;
}
function savePrefs(next) {
  prefsCache = next;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PREFS(), JSON.stringify(next, null, 2));
  } catch {}
}
export function getPreferred() {
  return loadPrefs().preferred || "auto";
}
export function setPreferred(id) {
  const p = loadPrefs();
  const next = id && id !== "auto" && allModels().some((c) => c.id === id) ? id : "auto";
  savePrefs({ ...p, preferred: next });
  return next;
}

/** Add a model from a provider's catalog (or a custom model ID) so it appears in the picker and Auto. */
export function addCustomModel({ provider, model, label = "", vision, strength } = {}) {
  const prov = String(provider || "").trim();
  const mod = String(model || "").trim();
  if (!PROVIDERS[prov] || !mod) throw new Error("Choose a valid provider and model ID");
  const p = loadPrefs();
  const id = `${prov}:${mod}`;
  if (!allModels().some((c) => c.id === id)) {
    const entry = { provider: prov, model: mod, label: String(label || "").trim() || prettyModelLabel(mod) };
    if (typeof vision === "boolean") entry.vision = vision;
    if (["strong", "normal", "light"].includes(strength)) entry.strength = strength;
    savePrefs({ ...p, customModels: [...p.customModels.filter((x) => !(x.provider === prov && x.model === mod)), entry] });
  }
  return id;
}

/** Remove a user-added model from the picker (switches back to Auto if it was selected). */
export function removeCustomModel(id) {
  const p = loadPrefs();
  const nextCustom = p.customModels.filter((x) => `${x.provider}:${x.model}` !== id);
  const nextPreferred = p.preferred === id ? "auto" : p.preferred;
  savePrefs({ preferred: nextPreferred, customModels: nextCustom });
  return nextPreferred;
}

const catalogCache = new Map(); // provider -> { at, models }
const CATALOG_TTL_MS = 10 * 60 * 1000;

/**
 * Fetch the live list of models available on a configured provider's API (cached for 10 min).
 * Returns [{ model, label, vision, strength, added }].
 */
export async function fetchProviderModels(provider, { refresh = false } = {}) {
  const prov = PROVIDERS[provider];
  if (!prov) throw new Error(`Unknown provider "${provider}"`);
  const key = process.env[prov.env];
  if (!key) throw new Error(`No API key configured for ${prov.label}`);

  const cached = !refresh && catalogCache.get(provider);
  let raw = cached && Date.now() - cached.at < CATALOG_TTL_MS ? cached.models : null;

  if (!raw) {
    if (provider === "gemini") {
      const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
        headers: { "x-goog-api-key": key },
        signal: AbortSignal.timeout(10000),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error?.message || `Gemini returned HTTP ${res.status}`);
      raw = (d.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => String(m.name || "").replace(/^models\//, ""))
        .filter((id) => /^gemini-/i.test(id) && !/embedding|imagen|tts|audio|live|aqa|robotics|computer-use/i.test(id))
        .map((model) => ({ model, label: prettyModelLabel(model), vision: true }));
    } else {
      const baseURLs = {
        groq: GROQ,
        zai: "https://api.z.ai/api/paas/v4",
        deepseek: "https://api.deepseek.com",
        openrouter: "https://openrouter.ai/api/v1",
      };
      const url = `${baseURLs[provider]}/models`;
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10000),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error?.message || d.message || `${prov.label} returned HTTP ${res.status}`);
      raw = (d.data || [])
        .map((m) => {
          const model = String(m.id || "").trim();
          const mods = m.architecture?.input_modalities || [];
          const vision = Array.isArray(mods) && mods.length ? mods.includes("image") : providerDefaults(provider, model).vision;
          return { model, label: String(m.name || "").trim() || prettyModelLabel(model), vision };
        })
        .filter((m) => m.model && !/whisper|tts|guard|embed|moderation|audio|image-gen|dall-e|flux|stable-diffusion/i.test(m.model));
    }
    // Always include the built-in models for this provider even if the endpoint omitted any.
    for (const m of prov.models()) {
      if (!raw.some((x) => x.model === m.model)) raw.unshift({ model: m.model, label: m.label || prettyModelLabel(m.model), vision: Boolean(m.vision) });
    }
    catalogCache.set(provider, { at: Date.now(), models: raw });
  }

  const existingIds = new Set(allModels().map((c) => c.id));
  return raw.map((m) => ({
    ...m,
    id: `${provider}:${m.model}`,
    strength: strengthOf({ id: `${provider}:${m.model}`, model: m.model }),
    added: existingIds.has(`${provider}:${m.model}`),
  }));
}

// ── resting models: rate limited, timed out, failing ────────────

const resting = new Map(); // id -> { until, reason }
function rest(id, ms, reason) {
  resting.set(id, { until: Date.now() + ms, reason });
}
const isResting = (id) => (resting.get(id)?.until || 0) > Date.now();
/** "in 15 min", "in 40 s", "soon" */
const backIn = (until) => {
  const s = Math.round((until - Date.now()) / 1000);
  return s >= 90 ? `in ${Math.round(s / 60)} min` : s >= 5 ? `in ${s} s` : "soon";
};

/**
 * Models to try for one request, best first. Fast models (Groq, under a second) come before slow
 * ones; with a screenshot, a fast model that can read it goes first, then the other fast models
 * (they still get the page text), then the slower ones that read screenshots. Groq's free tier
 * allows few tokens a minute per model, so spreading requests over its models keeps things quick.
 * The picked model, if any, always goes first.
 *
 * `hard` is the difference between "click the next button" and "this form has 12 fields and a rule
 * not to click Autofill": a hard step takes a strong model first and the light ones last, an easy
 * one the other way round, so the best models are spent where they earn it.
 */
export function modelsToTry({ images = false, hard = false } = {}) {
  const all0 = allModels();
  // with a screenshot, a model that can read it comes before one that can't; fast before slow
  const tier = (c) => (images ? (c.vision ? 0 : 3) : 0) + (c.fast ? 0 : 1);
  const muscle = (c) => {
    const s = STRENGTH[strengthOf(c)] ?? 1;
    return hard ? s : 2 - s;
  };
  let all = all0
    .map((c, i) => [c, i])
    .sort((a, b) => muscle(a[0]) - muscle(b[0]) || tier(a[0]) - tier(b[0]) || a[1] - b[1])
    .map(([c]) => c);
  // a model you picked by hand leads; so does a provider configured with BRAIN_PROVIDER
  const pick = getPreferred();
  const pinned = all.find((c) => c.id === (pick !== "auto" ? pick : primaryProvider()?.id));
  if (pinned) all = [pinned, ...all.filter((c) => c !== pinned)];
  const ready = all.filter((c) => !isResting(c.id));
  return ready.length ? ready : all; // everything resting: try them all anyway
}

/** For the model picker: every model there's a key for, plus providers you could add. */
export function listModels() {
  const models = allModels().map((c) => ({
    id: c.id,
    model: c.model,
    label: c.label || c.model,
    provider: PROVIDERS[c.provider]?.label || c.provider,
    providerId: c.provider,
    vision: Boolean(c.vision),
    fast: Boolean(c.fast),
    custom: Boolean(c.custom),
    strength: strengthOf(c),
    resting: isResting(c.id) ? `${resting.get(c.id).reason}, back ${backIn(resting.get(c.id).until)}` : null,
  }));
  const configured = Object.entries(PROVIDERS)
    .filter(([, p]) => Boolean(process.env[p.env]))
    .map(([name, p]) => ({ name, label: p.label }));
  const missing = Object.entries(PROVIDERS)
    .filter(([, p]) => !process.env[p.env])
    .map(([name, p]) => ({ name, label: p.label, env: p.env, keyUrl: p.keyUrl }));
  return { preferred: getPreferred(), models, configured, missing, last: lastModel };
}

let lastModel = null;

export class BrainError extends Error {}

/** The JSON object in a model reply (tolerates ```json fences and text around it). */
export function parseJsonReply(txt) {
  const s = String(txt || "").replace(/```(?:json)?/gi, "").trim();
  try {
    return JSON.parse(s);
  } catch {}
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(s.slice(start, end + 1));
  throw new Error("no JSON object in the reply");
}

const timeoutSignal = (signal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS));
const retryAfterMs = (res) => {
  const h = res.headers.get("retry-after");
  const s = Number(h);
  if (Number.isFinite(s) && s > 0) return Math.min(s * 1000, 15 * 60 * 1000);
  const when = h && Date.parse(h);
  return when ? Math.max(1000, when - Date.now()) : null;
};

// ── Gemini ────────────────────────────────────────────────────

// Gemini 2.5 turns thinking off with a zero budget; 3.x models take a level, "minimal" being the lowest.
const thinkingFor = (model) => (model.startsWith("gemini-2.5") ? { thinkingBudget: 0 } : { thinkingLevel: "minimal" });

async function callGemini(c, { system, text, images, schema, signal }) {
  const parts = [...images.map((buf) => ({ inline_data: { mime_type: "image/jpeg", data: buf.toString("base64") } })), { text }];
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${c.model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": c.key, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0, thinkingConfig: thinkingFor(c.model) },
    }),
    signal: timeoutSignal(signal),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return { status: res.status, error: d.error?.message?.split("\n")[0] || res.statusText, retryAfter: retryAfterMs(res) };
  return { text: (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(""), usage: d.usageMetadata || {} };
}

// ── OpenAI-compatible (Groq, Z.ai, DeepSeek, OpenRouter, …) ───

async function callOpenAI(c, { system, text, images, schema, signal }, retryNote = "") {
  const sys = `${system}\n\nReply with ONLY a JSON object (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(schema)}`;
  const useImages = c.vision && images.length;
  const userContent = useImages
    ? [{ type: "text", text: text + retryNote }, ...images.map((buf) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${buf.toString("base64")}` } }))]
    : text + retryNote;
  const body = { model: c.model, messages: [{ role: "system", content: sys }, { role: "user", content: userContent }], temperature: 0, max_tokens: 2048, ...c.extra };
  if (c.json === "json_object") body.response_format = { type: "json_object" };
  if (c.json === "json_schema") body.response_format = { type: "json_schema", json_schema: { name: "answer", schema, strict: false } };
  const res = await fetch(`${c.baseURL}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${c.key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: timeoutSignal(signal),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return { status: res.status, error: (d.error?.message || d.message || res.statusText || "").toString().split("\n")[0], retryAfter: retryAfterMs(res) };
  return { text: d.choices?.[0]?.message?.content || "", usage: d.usage || {} };
}

/**
 * @param {{system: string, text: string, images?: Buffer[], schema: object, signal?: AbortSignal}} req
 * @returns {Promise<{data: any, model: string, modelId: string, ms: number, usage: object}>}
 */
export async function ask({ hard = false, ...req }) {
  checkLimit();
  const r = await askAny({ ...req, hard });
  const cost = brainCost(r.model, r.usage);
  record({ source: "brain", model: r.model, ...cost });
  return { ...r, costUsd: cost.usd };
}

async function askAny({ system, text, images = [], schema, signal, hard = false }) {
  text = String(text).toWellFormed(); // page text cut mid-emoji
  system = String(system).toWellFormed();
  return tryModels({ images, signal, hard }, async (c) => {
    const call = c.kind === "gemini" ? callGemini : callOpenAI;
    const r = await call(c, { system, text, images, schema, signal });
    if (r.error) return r;
    try {
      return { value: { data: parseJsonReply(r.text) }, usage: r.usage };
    } catch {
      // one retry with a reminder, for models that wrap or truncate JSON
      if (c.kind !== "gemini") {
        try {
          const r2 = await callOpenAI(c, { system, text, images, schema, signal }, "\n\n(Your previous reply was not a valid JSON object. Reply with the JSON object only.)");
          if (!r2.error) return { value: { data: parseJsonReply(r2.text) }, usage: r2.usage };
        } catch {}
      }
      return { invalid: "answer wasn't valid JSON" };
    }
  });
}

/**
 * Try the models in Auto order until one answers. `attempt(c)` returns { value, usage } on success,
 * { status, error, retryAfter } for an HTTP error, or { invalid } for an unusable reply. Busy,
 * rate-limited or broken models rest for a while and the next one takes the request.
 */
async function tryModels({ images = [], signal, hard = false }, attempt) {
  const list = modelsToTry({ images: images.length > 0, hard });
  if (!list.length) throw new BrainError("No AI model is set up. Add a key (GROQ_API_KEY, GEMINI_API_KEY, …) to .env, or use ⋯ → AI models in the panel.");
  let lastErr = null;
  let quota = false;
  for (const c of list) {
    const t0 = Date.now();
    let r;
    try {
      r = await attempt(c);
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = new BrainError(`${c.id}: ${err.name === "TimeoutError" ? "timed out" : err.message}`);
      console.warn(`brain: ${c.id} ${err.name === "TimeoutError" ? "timed out" : err.message} after ${Date.now() - t0}ms`);
      rest(c.id, 60_000, err.name === "TimeoutError" ? "slow to answer" : "unreachable");
      continue;
    }
    if (r.invalid) {
      lastErr = new BrainError(`${c.id}: ${r.invalid}`);
      console.warn(`brain: ${c.id} ${r.invalid}`);
      continue;
    }
    if (r.error) {
      lastErr = new BrainError(`${c.id}: ${r.status} ${r.error}`);
      console.warn(`brain: ${c.id} ${r.status} after ${Date.now() - t0}ms: ${String(r.error).slice(0, 400)}${r.retryAfter ? ` (retry in ${Math.round(r.retryAfter / 1000)}s)` : ""}`);
      if (r.status === 429 || r.status === 402) {
        quota = true;
        // Groq says which limit: tokens or requests per minute, or per day (a rolling 24 hours)
        const daily = /per day|\b(?:TPD|RPD)\b/i.test(r.error || "");
        rest(c.id, r.retryAfter ?? (r.status === 402 ? 30 * 60_000 : daily ? 15 * 60_000 : 30_000), r.status === 402 ? "out of credit" : daily ? "daily limit reached" : "busy this minute");
      } else if (r.status === 401 || r.status === 403) rest(c.id, 30 * 60_000, "key not accepted");
      else if (r.status === 404) rest(c.id, 30 * 60_000, "model not available");
      // this request is bigger than the model takes (Groq's free tier: 8,000 tokens a minute): the model is
      // fine for smaller ones, so it isn't put aside; the next model takes this one
      else if (r.status === 413 || (r.status === 400 && /too large|context|tokens/i.test(r.error))) continue;
      else if (r.status >= 500) rest(c.id, 60_000, "provider busy");
      // anything else (e.g. Groq's "Tool choice is none, but model called a tool") is usually a
      // one-off quirk of that model's reply: let the next model answer instead of failing the task
      else rest(c.id, 15_000, "bad reply");
      continue;
    }
    if (process.env.VB_BRAIN_LOG !== "0") console.log(`brain: ${c.id} ok in ${Date.now() - t0}ms (${r.usage?.prompt_tokens ?? r.usage?.promptTokenCount ?? "?"} in)`);
    lastModel = { id: c.id, label: c.label || c.model };
    return { ...r.value, model: c.model, modelId: c.id, modelLabel: c.label || c.model, ms: Date.now() - t0, usage: r.usage };
  }
  if (quota && /\b(429|402)\b/.test(lastErr?.message || "")) {
    throw new BrainError("Every AI model is at its limit right now. Try again in a minute, or add another provider's key (⋯ → AI models).");
  }
  throw lastErr || new BrainError("No AI model available");
}

// ── tool calls ─────────────────────────────────────────────────

async function callGeminiTools(c, { system, text, images, tools, signal }) {
  const parts = [...images.map((buf) => ({ inline_data: { mime_type: "image/jpeg", data: buf.toString("base64") } })), { text }];
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${c.model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": c.key, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts }],
      tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }],
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
      generationConfig: { temperature: 0, thinkingConfig: thinkingFor(c.model) },
    }),
    signal: timeoutSignal(signal),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return { status: res.status, error: d.error?.message?.split("\n")[0] || res.statusText, retryAfter: retryAfterMs(res) };
  const out = d.candidates?.[0]?.content?.parts || [];
  return {
    calls: out.filter((p) => p.functionCall).map((p) => ({ name: p.functionCall.name, args: p.functionCall.args || {} })),
    text: out.map((p) => p.text || "").join(""),
    usage: d.usageMetadata || {},
  };
}

async function callOpenAITools(c, { system, text, images, tools, signal }, retryNote = "") {
  const useImages = c.vision && images.length;
  const userContent = useImages
    ? [{ type: "text", text: text + retryNote }, ...images.map((buf) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${buf.toString("base64")}` } }))]
    : text + retryNote;
  const body = {
    model: c.model,
    messages: [{ role: "system", content: system }, { role: "user", content: userContent }],
    tools: tools.map((t) => ({ type: "function", function: t })),
    tool_choice: "required",
    temperature: 0,
    max_tokens: 2048,
    ...c.extra,
  };
  const res = await fetch(`${c.baseURL}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${c.key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: timeoutSignal(signal),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return { status: res.status, error: (d.error?.message || d.message || res.statusText || "").toString().split("\n")[0], retryAfter: retryAfterMs(res) };
  const m = d.choices?.[0]?.message || {};
  const calls = [];
  for (const tc of m.tool_calls || []) {
    try {
      calls.push({ name: tc.function?.name, args: tc.function?.arguments ? JSON.parse(tc.function.arguments) : {} });
    } catch {}
  }
  return { calls, text: m.content || "", usage: d.usage || {} };
}

/**
 * Ask a model to call one or more of `tools` ([{ name, description, parameters }] with JSON Schema
 * parameters). Returns { calls: [{ name, args }], text, model, modelLabel, ms }. A model that
 * answers without calling a known tool gets one reminder, then the next model takes over.
 */
export async function askTools({ system, text, images = [], tools, signal, hard = false }) {
  checkLimit();
  text = String(text).toWellFormed();
  system = String(system).toWellFormed();
  const names = new Set(tools.map((t) => t.name));
  const r = await tryModels({ images, signal, hard }, async (c) => {
    const call = c.kind === "gemini" ? callGeminiTools : callOpenAITools;
    let r1 = await call(c, { system, text, images, tools, signal });
    if (r1.error) return r1;
    let calls = r1.calls.filter((x) => names.has(x.name));
    if (!calls.length && c.kind !== "gemini") {
      r1 = await callOpenAITools(c, { system, text, images, tools, signal }, "\n\n(Reply by calling one of the tools.)");
      if (r1.error) return r1;
      calls = r1.calls.filter((x) => names.has(x.name));
    }
    if (!calls.length) return { invalid: "didn't call a tool" };
    return { value: { calls, text: r1.text }, usage: r1.usage };
  });
  const cost = brainCost(r.model, r.usage);
  record({ source: "brain", model: r.model, ...cost });
  return { ...r, costUsd: cost.usd };
}
