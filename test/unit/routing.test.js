/**
 * Which steps are worth a strong model: big forms, steps after a mistake, and tasks with a rule the
 * model must not break. Everything else goes to a light model, because the free tiers are the
 * scarce thing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { hardness } from "../../src/smart.js";

const form = (n) => ({ elements: Array.from({ length: n }, (_, i) => ({ id: `e${i}`, role: "textbox", text: `Field ${i}` })) });

test("an ordinary step on a small page is easy", () => {
  assert.deepEqual(hardness({ snap: { elements: [{ id: "e1", role: "button", text: "Next" }] }, done: [] }), { hard: false, why: "" });
  assert.deepEqual(hardness({ snap: form(7), done: [{ description: "typed the price", outcome: "done (now at example.com/items)" }] }).hard, false);
});

test("a big form is hard", () => {
  const h = hardness({ snap: form(8) });
  assert.equal(h.hard, true);
  assert.equal(h.why, "a form with 8 fields");
  // a page of links and buttons isn't a form
  assert.equal(hardness({ snap: { elements: Array.from({ length: 20 }, () => ({ role: "link" })) } }).hard, false);
});

test("a step after a mistake is hard", () => {
  // the model's last click did nothing
  assert.equal(hardness({ done: [{ description: "click Save", outcome: "done, but the page unchanged (still example.com/items)" }] }).hard, true);
  // it was refused for clicking something the user ruled out
  assert.equal(hardness({ done: [{ description: "click Autofill", outcome: "failed: refused: you said not to click \"autofill\"" }] }).hard, true);
  // the completion check said it isn't finished
  assert.equal(hardness({ note: "IMPORTANT: the goal is NOT complete yet: no item in the list" }).hard, true);
  // a step that failed outright
  assert.equal(hardness({ done: [{ description: "click Okay", outcome: "failed: element e12 is not on the page" }] }).hard, true);
  // a background search that failed says nothing about the page
  assert.equal(hardness({ done: [{ description: "search the web", outcome: "failed: no results", research: true }] }).hard, false);
});

test("a task with a rule to not click something is hard throughout", () => {
  const h = hardness({ snap: form(2), rules: 'Never click "Autofill" or "Save": the user said so.' });
  assert.equal(h.hard, true);
  assert.match(h.why, /not to click/);
  // an old mistake further back doesn't keep ratcheting up
  const old = Array.from({ length: 6 }, (_, i) => ({ description: `step ${i}`, outcome: i === 0 ? "failed: something" : "done (now at example.com/items)" }));
  assert.equal(hardness({ done: old }).hard, false, "the last three steps are what count");
});
