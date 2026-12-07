/**
 * The task's notebook: facts worth carrying from one step to the next, kept by Gofer itself.
 *
 * The step history gets shorter as a task goes on (older steps are clipped to save tokens), and a
 * tab's page text disappears the moment the agent switches away from it. Both are how a code that
 * was plainly on screen — an OTP, an amount, an order number — goes missing two steps later, and
 * the task loops back to look it up again. Relying on the model to call `remember` doesn't fix it:
 * the step where it forgets is the step that needed it.
 *
 * So facts are collected as they happen: every value typed into the page, every confirmation or
 * error the page showed, and the code-like lines on a page just before the agent leaves it. They
 * are deduped, capped, and shown on every step under "What you know from this task".
 */

export const MAX_FACTS = 20;
export const MAX_FACT = 200;

/** Add lines to the notebook: newest last, repeats moved to the end, capped. */
export function addFacts(facts = [], lines = []) {
  const out = [...facts];
  for (const raw of lines) {
    const text = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_FACT);
    if (text.length < 2) continue;
    const key = text.toLowerCase();
    const at = out.findIndex((f) => f.toLowerCase() === key);
    if (at >= 0) out.splice(at, 1);
    out.push(text);
  }
  return out.slice(-MAX_FACTS);
}

const AMOUNT = /(?:[$€£₦]|\b(?:total|amount|balance|due|price|subtotal|order|invoice|reference|ref|ticket|booking)\b)[\s\S]{0,24}\d/i;
const CODE_WORD = /\b(?:code|otp|one[- ]?time|verification|verify|pin|passcode|password)\b/i;
const NOISE = /^(?:cookie|accept all|subscribe|sign in|log in|privacy|terms)\b/i;

/**
 * Lines from a page's text that are worth keeping when the agent leaves the page: a one-time code,
 * a total or an order number, but not navigation or boilerplate. Pure, so the rules are testable.
 * @param {string} text  the page's visible text
 * @param {number} max
 * @returns {string[]}
 */
export function pageFacts(text, max = 3) {
  const seen = new Set();
  const lines = [];
  for (const raw of String(text || "").split(/\n+/)) {
    const t = raw.replace(/\s+/g, " ").trim();
    if (t.length < 3 || t.length > 140 || seen.has(t) || NOISE.test(t)) continue;
    seen.add(t);
    lines.push(t);
  }
  const score = (t) => {
    let s = 0;
    if (CODE_WORD.test(t) && /\d{3,}/.test(t)) s += 4; // "Your Spotify login code is 792881"
    if (/^\d{4,8}$/.test(t)) s += 4; // a bare code on its own line
    if (AMOUNT.test(t)) s += 3;
    if (/\b\d{4,8}\b/.test(t)) s += 1; // any other long number: order ids, dates
    if (t.length > 100) s -= 1;
    return s;
  };
  return lines
    .map((t, i) => ({ t, s: score(t), i }))
    .filter((x) => x.s >= 3)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, max)
    .map((x) => x.t);
}

/** The notebook as prompt text. "" when there is nothing yet. */
export const factsPrompt = (facts = []) =>
  facts.length ? `What you know from this task (kept across steps and tab switches; use these values exactly, don't go and look them up again):\n${facts.map((f) => `  - ${f}`).join("\n")}\n\n` : "";

/**
 * Older steps in the prompt, clipped so they still say what happened: the beginning (what it did)
 * and the end (what the page answered — "the page said: …" lives at the end). Keeping only the
 * first N characters is how the useful half of a step disappeared.
 */
export const briefStep = (s, n = 220) => {
  const text = String(s ?? "");
  if (text.length <= n) return text;
  const head = Math.ceil(n * 0.62);
  const tail = n - head - 1;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
};
