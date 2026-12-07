/**
 * The task notebook: values and page messages must survive the two things that used to lose them —
 * old steps being clipped in the prompt, and a tab's text disappearing when the agent switches away.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { addFacts, pageFacts, factsPrompt, briefStep, MAX_FACTS } from "../../src/notebook.js";

test("facts are deduped, newest last, and capped", () => {
  let facts = addFacts([], ["Item name: USB-C Cable", "Category: Utilities"]);
  assert.deepEqual(facts, ["Item name: USB-C Cable", "Category: Utilities"]);
  // the same value again moves to the end instead of being listed twice
  facts = addFacts(facts, ["Item name: USB-C Cable"]);
  assert.deepEqual(facts, ["Category: Utilities", "Item name: USB-C Cable"]);
  // whitespace and empty lines are tidied away
  assert.deepEqual(addFacts([], ["  a  b ", "", "   "]), ["a b"]);
  const many = addFacts([], Array.from({ length: MAX_FACTS + 5 }, (_, i) => `field ${i}: value`));
  assert.equal(many.length, MAX_FACTS);
  assert.equal(many.at(-1), `field ${MAX_FACTS + 4}: value`, "the newest survive");
});

test("a page's one-time code and totals are kept; navigation and boilerplate are not", () => {
  const page = `
    Home   Orders   Bills   Settings
    Your Spotify login code is 792881
    Enter it in the app to finish signing in.
    Total due: $1,250.00
    Order #4471 has been dispatched
    Accept all cookies
    1,234 views
    Privacy policy
  `;
  const facts = pageFacts(page);
  assert.ok(facts.includes("Your Spotify login code is 792881"), JSON.stringify(facts));
  assert.ok(facts.includes("Total due: $1,250.00"), JSON.stringify(facts));
  assert.ok(facts.includes("Order #4471 has been dispatched"), JSON.stringify(facts));
  assert.ok(!facts.some((f) => /cookies|privacy|views|Home   Orders/i.test(f)), JSON.stringify(facts));
  assert.ok(facts.length <= 3);
});

test("a bare code on its own line counts, and a page of prose yields nothing", () => {
  assert.deepEqual(pageFacts("Enter this code:\n792881\nBack to login"), ["792881"]);
  assert.deepEqual(pageFacts("A page with no numbers or codes in it at all."), []);
  assert.deepEqual(pageFacts(""), []);
});

test("the prompt block is readable and absent when empty", () => {
  assert.equal(factsPrompt([]), "");
  const text = factsPrompt(["the page said: \"Added to queue\"", "Item name: USB-C Cable"]);
  assert.match(text, /^What you know from this task/);
  assert.match(text, /- the page said: "Added to queue"/);
  assert.match(text, /- Item name: USB-C Cable\n\n$/);
});

test("clipping an old step keeps both ends, so a page's answer isn't cut off", () => {
  const short = "clicked button \"Save\"; done";
  assert.equal(briefStep(short, 220), short);
  const long = `clicked button "Save"; done (now at https://example.com/a/very/long/path/that/goes/on/for/a/while?with=query&more=things) ; the page said: "Selling price must be positive"`;
  const out = briefStep(long, 120);
  assert.ok(out.length <= 121, `length ${out.length}`);
  assert.match(out, /^clicked button "Save"/, "the start says what it did");
  assert.match(out, /Selling price must be positive"$/, "the end keeps what the page answered");
});
