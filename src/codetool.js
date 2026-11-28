/**
 * Let the model drive a short run of page work as code, with four named helpers instead of a page
 * object: fill(label, value), click(text), pick(dropdown, option) and waitFor(text).
 *
 * Why: a form with twelve near-identical fields, or "add each of these until one goes through",
 * costs a model round-trip per action and one more when a click lands on the wrong thing. Written
 * once as code, the whole run happens in a second or two, and a step that failed can be retried in
 * place. The model never gets a browser object, the DOM, `require` or network access: only these
 * helpers, which resolve labels against the page view the rest of Gofer already uses.
 *
 * The safety checks are not skipped because it's code. The helpers run through the same executor as
 * every other step, and the runner refuses, before anything happens, to:
 *   - click something the user ruled out ("don't click Autofill"), and
 *   - click anything that discards unsaved work or saves/sends/pays/deletes.
 * Those come back as a failed step saying to use the click tool instead, where the user is asked
 * first. So the code tool makes Gofer faster, never less careful.
 */
import vm from "node:vm";
import { execute } from "./executor.js";
import { isForbidden, DISCARDS } from "./forbid.js";
import { stepFromAction } from "./recipe.js";

export const MAX_CODE_CHARS = 4000;
export const MAX_CALLS = 30;
const BUDGET_MS = 30_000;
const POLL_MS = 250;
const MAX_TEXT = 3000;

/** Buttons that finish a form or destroy something: code may not press them; the click tool asks. */
export const SUBMITS = /\b(?:save|submit|publish|post|send|delete|remove|discard|pay|buy|order|checkout|confirm|approve|book|reserve|sign|register|upload|install|transfer)\b/i;

/** Thrown to end the run with a message worth showing the model. */
export class CodeStop extends Error {
  constructor(message, { refused = false } = {}) {
    super(message);
    this.name = "CodeStop";
    this.refused = refused;
  }
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

const RANK = { button: 0, link: 1, menuitem: 1, tab: 1, option: 1, checkbox: 2, radio: 2, switch: 2, select: 2, combobox: 2, clickable: 3, textbox: 4 };

/** How well an element matches a label: 0 is an exact match, -1 no match at all. */
export function matchScore(el, label) {
  const want = norm(label);
  if (!want) return -1;
  const text = norm(el.text);
  const name = norm(el.inputName);
  const ph = norm(el.placeholder);
  if (text === want) return 0;
  if (name === want) return 1;
  if (ph === want) return 2;
  if (text.startsWith(want)) return 3;
  if (name.startsWith(want)) return 4;
  if (text.includes(want)) return 5;
  if (name.includes(want)) return 6;
  if (ph.includes(want)) return 7;
  return -1;
}

/** The element a helper means, or null. `roles` limits which kinds it may pick. */
export function findElement(elements = [], label, roles = null) {
  let best = null;
  let bestScore = Infinity;
  for (const el of elements) {
    if (roles && !roles.includes(el.role)) continue;
    const s = matchScore(el, label);
    if (s < 0) continue;
    if (s < bestScore || (s === bestScore && (RANK[el.role] ?? 99) < (RANK[best.role] ?? 99))) {
      best = el;
      bestScore = s;
    }
  }
  return best;
}

/** The nearest labels, for "nothing called that here: did you mean…". */
export function nearest(elements = [], label, n = 5) {
  const want = norm(label).split(" ").filter((w) => w.length > 1);
  return elements
    .map((el) => ({ el, text: String(el.text || el.placeholder || el.inputName || "").trim() }))
    .filter((x) => x.text)
    .map((x) => ({ ...x, hits: want.filter((w) => norm(x.text).includes(w)).length }))
    .sort((a, b) => b.hits - a.hits)
    .slice(0, n)
    .map((x) => `"${x.text.slice(0, 40)}" (${x.el.role})`);
}

const FIELD_ROLES = ["textbox", "searchbox", "combobox", "select", "spinbutton", "slider"];
const OPTION_ROLES = ["option", "menuitem", "menuitemradio", "menuitemcheckbox", "treeitem", "tab", "clickable", "button", "link"];

/** The words the model may use, for the tool description and the error at the end of a run. */
export const HELPERS = "fill(label, value) · click(text) · pick(dropdown, option) · waitFor(text, ms?) · text() · scrollTo(text) · log(...)";

/**
 * Run one code step. Never throws for a page problem: returns what happened, so the loop can tell
 * the model instead of ending the task.
 *
 * @param {object} input
 * @param {string} input.code  The model's code (may use await at the top level).
 * @param {import('./browser.js').BrowserManager} input.browser
 * @param {string[]} input.forbidden  Clicks the user ruled out.
 * @param {boolean} input.autoApprove  The user said "just do it": skips nothing that's forbidden.
 * @param {Function} [input.exec]  Executor function (defaults to executor.execute; injectable for tests).
 * @param {number} [input.budgetMs]  Total time budget in ms.
 * @returns {Promise<{ok: boolean, detail: string, outcome: string, refused: boolean, notes: string[], filled: boolean, submitted: boolean, records: object[]}>}
 */
export async function runCode({ code, browser, forbidden = [], autoApprove = false, exec = execute, budgetMs = BUDGET_MS }) {
  const src = String(code ?? "").trim();
  if (!src) return fail("the code was empty");
  if (src.length > MAX_CODE_CHARS) return fail(`the code is too long (${src.length} characters; keep it under ${MAX_CODE_CHARS})`);
  const page = await browser.ensurePage();
  if (!page || page.isClosed?.()) return fail("no page to work on");

  const started = Date.now();
  const notes = [];
  const records = [];
  let filled = false;
  let submitted = false;
  let calls = 0;
  let snap = await browser.snapshot(page).catch(() => null);

  const checkTime = () => {
    if (Date.now() - started > budgetMs) throw new CodeStop(`the code took longer than ${Math.round(budgetMs / 1000)}s; keep it shorter`);
  };
  const budget = () => {
    checkTime();
    if (++calls > MAX_CALLS) throw new CodeStop(`the code made more than ${MAX_CALLS} page actions; split it into steps`);
  };
  const refresh = async () => {
    snap = (await browser.snapshot(page).catch(() => null)) || snap;
    return snap?.elements || [];
  };
  const elements = () => snap?.elements || [];

  const need = (label, roles = null) => {
    const el = findElement(elements(), label, roles);
    if (el) return el;
    const near = nearest(elements(), label);
    const where = roles ? ` (looking for ${roles.join("/")})` : "";
    throw new CodeStop(`nothing on the page matches "${label}"${where}${near.length ? `; nearest: ${near.join(", ")}` : ""}. Scroll to it, or use the element list from the last step.`);
  };

  // the safety gate: what may be clicked at all, before it's clicked
  const mayTouch = (el) => {
    const rule = isForbidden(el, forbidden);
    if (rule) throw new CodeStop(`refused: the user said not to click "${rule}", and this is ${el.role} "${el.text}". Use another control.`, { refused: true });
  };
  const mayClick = (el, what = "click") => {
    mayTouch(el);
    if (DISCARDS.test(el.text || "")) {
      throw new CodeStop(`"${el.text}" throws away unsaved work, so code won't press it: use the click tool, where the user is asked first.`, { refused: true });
    }
    if (!autoApprove && SUBMITS.test(el.text || "")) {
      throw new CodeStop(`"${el.text}" saves, sends or deletes, which needs the user's OK: do that one with the click tool.`, { refused: true });
    }
    if (what === "click" && el.role === "textbox") throw new CodeStop(`"${el.text || el.placeholder}" is a field, not a button: use fill("${el.text || el.placeholder}", value)`);
  };

  const act = async (action) => {
    budget();
    const rec = stepFromAction(action, snap, false);
    const res = await exec(action, browser);
    if (res?.ok && rec) records.push(rec);
    await refresh();
    return res;
  };

  const helpers = {
    async fill(label, value) {
      const el = need(label, FIELD_ROLES);
      mayTouch(el);
      if (el.role === "select") throw new CodeStop(`"${el.text}" is a dropdown: use pick("${el.text}", option)`);
      const r = await act({ type: "type_into_field", targetId: el.id, text: String(value ?? ""), submit: false, label: `fill ${el.text}` });
      if (!r?.ok) throw new CodeStop(`could not type into "${el.text}"`);
      filled = true;
      notes.push(`${el.text || el.inputName || el.placeholder}: ${String(value ?? "").slice(0, 60)}`);
      return true;
    },
    async click(label) {
      const el = need(label);
      mayClick(el);
      const r = await act({ type: "click_element", targetId: el.id, label: `click ${el.text}` });
      if (!r?.ok) throw new CodeStop(`could not click "${el.text}"`);
      if (SUBMITS.test(el.text || "")) submitted = true;
      notes.push(`clicked ${el.text}`);
      return true;
    },
    async pick(dropdown, option) {
      const el = need(dropdown, [...FIELD_ROLES, "button", "combobox", "clickable"]);
      if (el.role === "select") {
        mayTouch(el);
        const r = await act({ type: "select_option", targetId: el.id, text: String(option ?? ""), label: `pick ${option} in ${el.text}` });
        if (!r?.ok) throw new CodeStop(`could not choose "${option}" in "${el.text}"`);
        filled = true;
        notes.push(`${el.text} = ${option}`);
        return true;
      }
      mayClick(el, "pick");
      await act({ type: "click_element", targetId: el.id, label: `open ${el.text}` });
      // a dropdown drawn in the page: its options appear as elements once it's open
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        const opt = findElement(await refresh(), option, OPTION_ROLES);
        if (opt) {
          mayClick(opt, "pick");
          const r = await act({ type: "click_element", targetId: opt.id, label: `pick ${option}` });
          if (r?.ok) {
            filled = true;
            notes.push(`${el.text} = ${option}`);
            return true;
          }
        }
      }
      throw new CodeStop(`"${el.text}" opened, but no option called "${option}" appeared; it may need typing: use fill or the element list.`);
    },
    async waitFor(text, ms = 8000) {
      budget();
      const want = norm(text);
      const until = Date.now() + Math.min(Number(ms) || 8000, 15000);
      while (Date.now() < until) {
        checkTime();
        const body = await page.evaluate(() => document.body?.innerText || "").catch(() => "");
        const shown = norm(body).includes(want) || (await refresh()).some((e) => norm(e.text).includes(want));
        if (shown) {
          notes.push(`saw "${text}"`);
          return true;
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      throw new CodeStop(`"${text}" did not appear within ${Math.round((Number(ms) || 8000) / 1000)}s`);
    },
    async text() {
      budget();
      return String(await page.evaluate(() => document.body?.innerText || "").catch(() => "")).slice(0, MAX_TEXT);
    },
    async scrollTo(text) {
      budget();
      const el = need(text);
      await page.locator(`[data-vb-id="${el.id}"]`).first().scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await refresh();
      notes.push(`scrolled to ${el.text || text}`);
      return true;
    },
    log(...args) {
      notes.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ").slice(0, 200));
    },
  };

  // a fresh VM context: the code sees these helpers and standard JS, and nothing of Node — no
  // process, no require, no imports, no network. A runaway loop is cut off by the timeout.
  const sandbox = vm.createContext({
    ...helpers,
    console: { log: helpers.log, info: helpers.log, warn: helpers.log, error: helpers.log },
  });
  let timer;
  try {
    const p = vm.runInContext(`(async () => {\n${src}\n})()`, sandbox, { timeout: 5000, filename: "gofer-step.js" });
    await Promise.race([
      p,
      new Promise((_, rej) => (timer = setTimeout(() => rej(new CodeStop(`the code took longer than ${Math.round(budgetMs / 1000)}s; keep it shorter`)), budgetMs + 2000))),
    ]);
  } catch (err) {
    const msg = String(err?.message || err);
    const refused = Boolean(err?.refused);
    await refresh().catch(() => {});
    return {
      ok: false,
      refused,
      notes,
      filled,
      submitted,
      records,
      detail: msg.slice(0, 160),
      outcome: `failed: ${msg.slice(0, 300)}${notes.length ? ` (did: ${notes.slice(-6).join("; ")})` : ""}`,
    };
  } finally {
    clearTimeout(timer);
  }
  await refresh().catch(() => {});
  const did = notes.length ? notes.slice(0, 12).join("; ") : "no page actions";
  return {
    ok: true,
    refused: false,
    notes,
    filled,
    submitted,
    records,
    detail: did.slice(0, 160),
    outcome: `ran the code: ${did} (now at ${String(snap?.url || page.url()).slice(0, 100)})`,
  };
}

const fail = (msg) => ({ ok: false, refused: false, notes: [], filled: false, submitted: false, records: [], detail: msg.slice(0, 160), outcome: `failed: ${msg}` });
