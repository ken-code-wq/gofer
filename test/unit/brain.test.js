import { test } from "node:test";
import assert from "node:assert/strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.VB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vb-brain-"));
const KEYS = ["BRAIN_PROVIDER", "BRAIN_API_KEY", "BRAIN_MODEL", "BRAIN_BASE_URL", "BRAIN_VISION", "GEMINI_API_KEY", "GROQ_API_KEY", "ZAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const reset = () => KEYS.forEach((k) => delete process.env[k]);
const { parseJsonReply, primaryProvider, modelsToTry, hasBrain, setPreferred, listModels } = await import("../../src/brain.js");

test("JSON replies are parsed even with fences or surrounding text", () => {
  assert.deepEqual(parseJsonReply('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonReply('```json\n{"steps":["x"]}\n```'), { steps: ["x"] });
  assert.deepEqual(parseJsonReply('Sure! Here it is: {"answer":"3 pending"} Hope that helps.'), { answer: "3 pending" });
  assert.throws(() => parseJsonReply("no json here"));
});

test("provider presets: GLM via Z.ai first, Gemini as fallback; nothing configured = no brain", () => {
  reset();
  assert.equal(hasBrain(), false);
  process.env.BRAIN_PROVIDER = "zai";
  process.env.BRAIN_API_KEY = "k";
  process.env.GEMINI_API_KEY = "g";
  const p = primaryProvider();
  assert.equal(p.baseURL, "https://api.z.ai/api/paas/v4");
  assert.equal(p.model, "glm-5.3-flash");
  assert.equal(p.vision, true);
  assert.deepEqual(p.extra, { thinking: { type: "disabled" } });
  const order = modelsToTry().map((c) => c.id);
  assert.equal(order[0], "zai:glm-5.3-flash");
  assert.ok(order.slice(1).every((id) => id.startsWith("gemini:")));
  process.env.BRAIN_PROVIDER = "deepseek";
  process.env.BRAIN_MODEL = "deepseek-flash";
  assert.equal(primaryProvider().model, "deepseek-flash");
  assert.equal(primaryProvider().vision, false);
  reset();
  Object.entries(saved).forEach(([k, v]) => v !== undefined && (process.env[k] = v));
});

test("several providers: a simple step gets a light model, a hard one gets the strongest", () => {
  reset();
  process.env.GROQ_API_KEY = "gq";
  process.env.GEMINI_API_KEY = "g";
  const ids = (o) => o.map((c) => c.id);
  // an ordinary step: the light models first (that's what the free tiers can afford), strong last
  const easy = ids(modelsToTry());
  assert.equal(easy[0], "groq:openai/gpt-oss-20b");
  assert.equal(easy[1], "gemini:gemini-3.5-flash-lite");
  assert.equal(easy.at(-1), "gemini:gemini-3.5-flash");
  // a hard step: the strong models first
  const hard = ids(modelsToTry({ hard: true }));
  assert.deepEqual(hard.slice(0, 2), ["groq:openai/gpt-oss-120b", "gemini:gemini-3.5-flash"]);
  assert.equal(hard[2], "groq:qwen/qwen3.8-27b", "then the middle model");
  assert.equal(hard.at(-1), "gemini:gemini-2.5-flash-lite", "light models last");
  // a hard step with a screenshot: the strong model that can actually see the page
  assert.equal(modelsToTry({ hard: true, images: true })[0].id, "gemini:gemini-3.5-flash");
  // every model is still tried, once, whichever way the order runs
  assert.equal(new Set([...easy, ...hard]).size, easy.length);
  assert.equal(easy.length, 7);
  // a model you picked still goes first, hard step or not
  assert.equal(setPreferred("gemini:gemini-2.5-flash-lite"), "gemini:gemini-2.5-flash-lite");
  assert.equal(modelsToTry({ images: true })[0].id, "gemini:gemini-2.5-flash-lite");
  assert.equal(modelsToTry({ hard: true })[0].id, "gemini:gemini-2.5-flash-lite");
  assert.equal(setPreferred("nope:missing"), "auto");
  const l = listModels();
  assert.ok(l.models.some((m) => m.provider === "Groq" && m.vision));
  assert.ok(l.missing.some((m) => m.env === "ZAI_API_KEY"));
  // the picker says what each model is for
  assert.equal(l.models.find((m) => m.label === "GPT-OSS 120B").strength, "strong");
  assert.equal(l.models.find((m) => m.label === "GPT-OSS 20B").strength, "light");
  reset();
  Object.entries(saved).forEach(([k, v]) => v !== undefined && (process.env[k] = v));
});

test("tool calls: an odd 400 from one model hands the request to the next; tool arguments are parsed", async () => {
  reset();
  process.env.GROQ_API_KEY = "gq";
  setPreferred("auto");
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body.model);
    if (seen.length === 1) return new Response(JSON.stringify({ error: { message: "Tool choice is none, but model called a tool" } }), { status: 400 });
    assert.equal(body.tool_choice, "required");
    assert.equal(body.tools[0].type, "function");
    const tool_calls = [{ function: { name: "web_search", arguments: '{"query":"uncle pete toys jingle","description":"search"}' } }];
    return new Response(JSON.stringify({ choices: [{ message: { content: "", tool_calls } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  try {
    const { askTools } = await import("../../src/brain.js");
    const tools = [{ name: "web_search", description: "search", parameters: { type: "object", properties: { query: { type: "string" } } } }];
    const r = await askTools({ system: "s", text: "t", tools });
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
    assert.deepEqual(r.calls, [{ name: "web_search", args: { query: "uncle pete toys jingle", description: "search" } }]);
  } finally {
    globalThis.fetch = realFetch;
    reset();
    Object.entries(saved).forEach(([k, v]) => v !== undefined && (process.env[k] = v));
  }
});

test("custom models and live provider catalog discovery", async () => {
  const { addCustomModel, removeCustomModel, fetchProviderModels, listModels, setPreferred } = await import("../../src/brain.js");
  const saved = { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY };
  process.env.DEEPSEEK_API_KEY = "sk-test";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /api\.deepseek\.com\/models/);
    return new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-v4.1-flash" }] }), { status: 200 });
  };
  try {
    const catalog = await fetchProviderModels("deepseek", { refresh: true });
    assert.ok(catalog.some((m) => m.model === "deepseek-v4.1-flash"));
    assert.ok(catalog.some((m) => m.model === "deepseek-chat" && m.added === true));

    const id = addCustomModel({ provider: "deepseek", model: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", strength: "strong" });
    assert.equal(id, "deepseek:deepseek-v4.1-flash");
    setPreferred(id);
    assert.equal(listModels().preferred, id);
    assert.ok(listModels().models.some((m) => m.id === id && m.custom === true));

    removeCustomModel(id);
    assert.equal(listModels().preferred, "auto");
    assert.ok(!listModels().models.some((m) => m.id === id));
  } finally {
    globalThis.fetch = realFetch;
    if (saved.DEEPSEEK_API_KEY === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = saved.DEEPSEEK_API_KEY;
  }
});
