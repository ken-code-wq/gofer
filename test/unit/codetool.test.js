/**
 * The code tool: label matching, sandbox isolation, budgets, and the safety gate that refuses
 * ruled-out clicks, discard buttons, and submits (unless autoApprove).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchScore, findElement, nearest, runCode, MAX_CODE_CHARS, MAX_CALLS } from "../../src/codetool.js";
import { stepFromCall, toAction, goalSystem } from "../../src/smart.js";

const mockBrowser = (elements, { body = "", url = "https://example.com/form" } = {}) => {
  const state = { elements: [...elements], body, url };
  const page = {
    url: () => state.url,
    isClosed: () => false,
    evaluate: async () => state.body,
    locator: () => ({ first: () => ({ scrollIntoViewIfNeeded: async () => {} }) }),
  };
  return {
    state,
    ensurePage: async () => page,
    snapshot: async () => ({ url: state.url, elements: state.elements }),
  };
};

test("matchScore and findElement prefer exact labels, then inputName/placeholder, then prefixes/substrings", () => {
  const els = [
    { id: "e1", role: "textbox", text: "Item name", inputName: "name", placeholder: "e.g. USB cable" },
    { id: "e2", role: "button", text: "Item" },
    { id: "e3", role: "textbox", text: "Selling price", inputName: "price" },
    { id: "e4", role: "textbox", text: "", placeholder: "Notes" },
  ];
  assert.equal(matchScore(els[0], "item name"), 0);
  assert.equal(matchScore(els[0], "name"), 1);
  assert.equal(matchScore(els[3], "Notes"), 2);
  assert.equal(matchScore(els[0], "item"), 3);
  assert.equal(matchScore(els[0], "unrelated"), -1);

  assert.equal(findElement(els, "Item")?.id, "e2");
  assert.equal(findElement(els, "Item", ["textbox"])?.id, "e1");
  assert.equal(findElement(els, "price")?.id, "e3");
  assert.equal(findElement(els, "Notes")?.id, "e4");
  assert.equal(findElement(els, "nope"), null);
  assert.ok(nearest(els, "selling").some((x) => x.includes("Selling price")));
});

test("runCode fills fields, picks dropdowns, records actions, and reports what it did", async () => {
  const browser = mockBrowser([
    { id: "e1", role: "textbox", text: "Item name" },
    { id: "e2", role: "textbox", text: "Selling price" },
    { id: "e3", role: "select", text: "Category" },
    { id: "e4", role: "button", text: "Add row" },
  ]);
  const ran = [];
  const exec = async (action) => {
    ran.push(action);
    return { ok: true };
  };

  const r = await runCode({
    code: `
      await fill("Item name", "USB-C Cable");
      await fill("Selling price", "12.50");
      await pick("Category", "Office");
      await click("Add row");
      log("ready");
    `,
    browser,
    exec,
  });

  assert.equal(r.ok, true, r.outcome);
  assert.equal(r.refused, false);
  assert.equal(r.filled, true);
  assert.equal(r.submitted, false);
  assert.deepEqual(
    ran.map((a) => [a.type, a.targetId, a.text ?? null]),
    [
      ["type_into_field", "e1", "USB-C Cable"],
      ["type_into_field", "e2", "12.50"],
      ["select_option", "e3", "Office"],
      ["click_element", "e4", null],
    ],
  );
  assert.equal(r.records.length, 4);
  assert.match(r.outcome, /Item name: USB-C Cable/);
  assert.match(r.outcome, /Category = Office/);
  assert.match(r.outcome, /clicked Add row/);
});

test("safety gate refuses forbidden clicks, discards, and submits unless autoApprove", async () => {
  const els = [
    { id: "e1", role: "button", text: "Autofill" },
    { id: "e2", role: "button", text: "Close anyway" },
    { id: "e3", role: "button", text: "Save item" },
    { id: "e4", role: "textbox", text: "Name" },
  ];
  const ran = [];
  const exec = async (a) => (ran.push(a), { ok: true });

  // 1. Forbidden click (even with autoApprove: true)
  const r1 = await runCode({ code: `await click("Autofill");`, browser: mockBrowser(els), forbidden: ["autofill"], autoApprove: true, exec });
  assert.equal(r1.ok, false);
  assert.equal(r1.refused, true);
  assert.match(r1.detail, /not to click "autofill"/);
  assert.equal(ran.length, 0);

  // 2. Discard button (even with autoApprove: true)
  const r2 = await runCode({ code: `await click("Close anyway");`, browser: mockBrowser(els), autoApprove: true, exec });
  assert.equal(r2.ok, false);
  assert.equal(r2.refused, true);
  assert.match(r2.detail, /throws away unsaved work/);
  assert.equal(ran.length, 0);

  // 3. Submit button refused without autoApprove
  const r3 = await runCode({ code: `await click("Save item");`, browser: mockBrowser(els), autoApprove: false, exec });
  assert.equal(r3.ok, false);
  assert.equal(r3.refused, true);
  assert.match(r3.detail, /click tool/);
  assert.equal(ran.length, 0);

  // 4. Submit button allowed when autoApprove is true (and sets submitted=true)
  const r4 = await runCode({ code: `await click("Save item");`, browser: mockBrowser(els), autoApprove: true, exec });
  assert.equal(r4.ok, true);
  assert.equal(r4.submitted, true);
  assert.equal(ran.length, 1);

  // 5. Clicking a textbox tells the model to use fill() instead
  const r5 = await runCode({ code: `await click("Name");`, browser: mockBrowser(els), exec });
  assert.equal(r5.ok, false);
  assert.equal(r5.refused, false);
  assert.match(r5.detail, /use fill/);
});

test("pick handles custom dropdowns whose options appear after clicking", async () => {
  const browser = mockBrowser([{ id: "e1", role: "combobox", text: "Vendor" }]);
  const ran = [];
  const exec = async (action) => {
    ran.push(action);
    if (action.targetId === "e1") {
      browser.state.elements.push({ id: "e2", role: "option", text: "Acme Ltd" });
    }
    return { ok: true };
  };

  const r = await runCode({ code: `await pick("Vendor", "Acme Ltd");`, browser, exec });
  assert.equal(r.ok, true, r.outcome);
  assert.deepEqual(
    ran.map((a) => a.targetId),
    ["e1", "e2"],
  );
  assert.match(r.detail, /Vendor = Acme Ltd/);
});

test("sandbox hides Node globals and enforces size, call and syntax limits", async () => {
  const browser = mockBrowser([{ id: "e1", role: "button", text: "Next" }]);
  const exec = async () => ({ ok: true });

  const iso = await runCode({
    code: `log(typeof process, typeof require, typeof fetch, typeof Buffer);`,
    browser,
    exec,
  });
  assert.equal(iso.ok, true);
  assert.equal(iso.detail, "undefined undefined undefined undefined");

  const empty = await runCode({ code: "   ", browser, exec });
  assert.equal(empty.ok, false);
  assert.match(empty.detail, /empty/);

  const tooLong = await runCode({ code: "x".repeat(MAX_CODE_CHARS + 1), browser, exec });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.detail, /too long/);

  const tooMany = await runCode({
    code: `for (let i = 0; i < ${MAX_CALLS + 5}; i++) await click("Next");`,
    browser,
    exec,
  });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.detail, /more than/);

  const badSyntax = await runCode({ code: `await fill(`, browser, exec });
  assert.equal(badSyntax.ok, false);
  assert.equal(badSyntax.refused, false);
});

test("smart.js wires run_code through stepFromCall, toAction, and goalSystem", () => {
  const step = stepFromCall({ name: "run_code", args: { code: 'await fill("Name", "Acme");', description: "fill name" } });
  assert.equal(step.status, "continue");
  assert.equal(step.action.type, "run_code");
  assert.equal(step.action.code, 'await fill("Name", "Acme");');

  assert.deepEqual(toAction(step, { elements: [] }), { code: 'await fill("Name", "Acme");' });
  assert.match(toAction({ action: { type: "run_code", code: "   " } }, { elements: [] }).error, /without code/);

  assert.doesNotMatch(goalSystem({ code: false }), /run_code/);
  assert.match(goalSystem({ code: true }), /run_code/);
});
