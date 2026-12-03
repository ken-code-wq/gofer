/**
 * The code tool against a real Chromium page: fills inputs, picks from both a native <select> and a
 * custom popup dropdown, ticks a checkbox, reads text, and refuses Autofill / Save without touching
 * the page.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { axSnapshot } from "../../src/axtree.js";
import { buildSnapshot } from "../../src/snapshot.js";
import { runCode } from "../../src/codetool.js";

const PAGE = `<!doctype html><html><head><title>New item</title></head><body>
<h1>New item</h1>
<form id="f">
  <label for="name">Item name</label>
  <input id="name" name="name" placeholder="e.g. USB cable">
  <label for="price">Selling price</label>
  <input id="price" name="price" type="number">
  <label for="cat">Category</label>
  <select id="cat" name="category"><option>Utilities</option><option>Office</option></select>
  <button type="button" id="vendor-btn" aria-haspopup="listbox" onclick="document.getElementById('vendor-menu').hidden=false">Vendor</button>
  <div id="vendor-menu" role="listbox" hidden>
    <div role="option" tabindex="0" onclick="window.vendor='Acme Ltd';this.parentNode.hidden=true">Acme Ltd</div>
    <div role="option" tabindex="0" onclick="window.vendor='Globex';this.parentNode.hidden=true">Globex</div>
  </div>
  <input type="checkbox" id="sell" name="sell">
  <label for="sell">I sell this product</label>
  <button type="button" onclick="window.autofilled=true">Autofill</button>
  <button type="button" onclick="window.saved=true">Save item</button>
  <button type="button" onclick="window.discarded=true">Close anyway</button>
</form>
</body></html>`;

test("runCode fills a real form, picks custom dropdowns, and enforces safety gates", { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.route("**/*", (route) => route.fulfill({ body: PAGE, contentType: "text/html" }));
    await page.goto("https://example.com/items/new");

    const bm = {
      page,
      pages: [page],
      ensurePage: async () => page,
      overlay: async () => {},
      snapshot: async (p = page) => buildSnapshot(await axSnapshot(p)),
    };

    const r = await runCode({
      code: `
        await fill("Item name", "USB-C Cable");
        await fill("Selling price", "14.99");
        await pick("Category", "Office");
        await pick("Vendor", "Acme Ltd");
        await click("I sell this product");
      `,
      browser: bm,
      forbidden: ["autofill"],
    });
    assert.equal(r.ok, true, r.outcome);
    assert.equal(r.filled, true);
    assert.equal(r.submitted, false);

    assert.equal(await page.inputValue("#name"), "USB-C Cable");
    assert.equal(await page.inputValue("#price"), "14.99");
    assert.equal(await page.inputValue("#cat"), "Office");
    assert.equal(await page.evaluate(() => window.vendor), "Acme Ltd");
    assert.equal(await page.evaluate(() => document.getElementById("sell").checked), true);

    // Autofill is forbidden and never clicked
    const rAutofill = await runCode({ code: `await click("Autofill");`, browser: bm, forbidden: ["autofill"] });
    assert.equal(rAutofill.ok, false);
    assert.equal(rAutofill.refused, true);
    assert.equal(await page.evaluate(() => Boolean(window.autofilled)), false);

    // Save is refused in code unless autoApprove; Close anyway is always refused in code
    const rSave = await runCode({ code: `await click("Save item");`, browser: bm, forbidden: ["autofill"] });
    assert.equal(rSave.ok, false);
    assert.equal(rSave.refused, true);
    assert.equal(await page.evaluate(() => Boolean(window.saved)), false);

    const rDiscard = await runCode({ code: `await click("Close anyway");`, browser: bm, autoApprove: true });
    assert.equal(rDiscard.ok, false);
    assert.equal(rDiscard.refused, true);
    assert.equal(await page.evaluate(() => Boolean(window.discarded)), false);
  } finally {
    await browser.close();
  }
});
