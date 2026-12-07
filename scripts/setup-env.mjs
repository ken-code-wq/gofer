#!/usr/bin/env node
/**
 * Safely inspect or update Gofer's .env file without ever printing secret values.
 * Designed for both humans and coding agents:
 *
 *   node scripts/setup-env.mjs --check
 *   node scripts/setup-env.mjs --set GEMINI_API_KEY=... --set GROQ_API_KEY=...
 *   node scripts/setup-env.mjs --from-env
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = process.env.VB_ENV_FILE || path.join(ROOT, ".env");

const KNOWN_KEYS = [
  "GROQ_API_KEY",
  "GEMINI_API_KEY",
  "SUBQ_API_KEY",
  "TYPESAFE_API_KEY",
  "ZAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  "BRAIN_PROVIDER",
  "BRAIN_API_KEY",
  "BRAIN_MODEL",
  "BRAIN_BASE_URL",
  "BRAIN_STRONG_MODELS",
  "TAVILY_API_KEY",
  "BRAVE_SEARCH_API_KEY",
];

function parseEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (v) out[k] = v;
  }
  return out;
}

function writeKeys(file, updates) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : ["# Gofer API keys"];
  for (const [k, v] of updates) {
    const rx = new RegExp(`^\\s*#?\\s*${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);
    const idx = lines.findIndex((l) => rx.test(l));
    if (idx >= 0) lines[idx] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
}

const args = process.argv.slice(2);
const updates = [];
let fromEnv = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--set" && args[i + 1]) {
    const pair = args[++i];
    const eq = pair.indexOf("=");
    if (eq < 1) {
      console.error("Expected --set KEY=VALUE");
      process.exit(1);
    }
    const k = pair.slice(0, eq).trim();
    const v = pair.slice(eq + 1).trim();
    if (!KNOWN_KEYS.includes(k)) {
      console.error(`Unknown key "${k}". Supported: ${KNOWN_KEYS.join(", ")}`);
      process.exit(1);
    }
    if (!v) {
      console.error(`Empty value for ${k}`);
      process.exit(1);
    }
    updates.push([k, v]);
  } else if (args[i] === "--from-env") {
    fromEnv = true;
  }
}

if (fromEnv) {
  for (const k of KNOWN_KEYS) {
    const v = String(process.env[k] || "").trim();
    if (v) updates.push([k, v]);
  }
}

if (updates.length) {
  writeKeys(ENV_FILE, updates);
  console.log(`Updated ${ENV_FILE} (mode 0600) with: ${updates.map(([k]) => k).join(", ")}`);
}

const current = parseEnv(ENV_FILE);
const set = KNOWN_KEYS.filter((k) => Boolean(current[k]));
const missing = ["GROQ_API_KEY", "GEMINI_API_KEY", "SUBQ_API_KEY"].filter((k) => !current[k]);
console.log(`Env file: ${ENV_FILE}`);
console.log(`Configured: ${set.length ? set.join(", ") : "(none)"}`);
if (missing.length) console.log(`Recommended missing: ${missing.join(", ")}`);
