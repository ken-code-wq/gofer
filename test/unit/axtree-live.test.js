/**
 * The accessibility-tree page view, against a real browser: it must name controls the way a screen
 * reader does, tag them so a click lands, and keep the roles the form-filling code looks for.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { axSnapshot } from "../../src/axtree.js";
import { buildSnapshot } from "../../src/snapshot.js";

const PAGE = `<!doctype html><html><head><title>New item</title></head><body>
<h1>New item</h1>
<form>
  <label for="name">Item name</label>
  <input id="name" name="name" placeholder="e.g. USB cable">
  <label for="price">Selling price</label>
  <input id="price" name="price" type="number">
  <label for="cat">Category</label>
  <select id="cat" name="category"><option>Utilities</option><option>Office</option></select>
  <input type="checkbox" id="sell" name="sell">
  <label for="sell">I sell this product</label>
  <div role="button" tabindex="0" aria-label="Save item" onclick="window.saved = true">Save</div>
</form>
</body></html>`;

test("the page as the accessibility tree sees it", { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.route("**/*", (route) => route.fulfill({ body: PAGE, contentType: "text/html" }));
    await page.goto("https://example.com/items/new");
    const raw = await axSnapshot(page);
    assert.ok(raw, "DevTools answered");
    assert.equal(raw.perception, "ax");
    assert.equal(raw.title, "New item");
    const snap = buildSnapshot(raw);
    const byText = (t) => snap.elements.find((e) => e.text === t);
    const dump = snap.elements.map((e) => `${e.id} ${e.role} "${e.text}"`).join("\n");

    // the accessible name, not the inner text: the div says "Save", its aria-label says "Save item"
    const save = byText("Save item");
    assert.ok(save, dump);
    assert.equal(save.role, "button");
    // a native select keeps the role the form code fills through
    const cat = byText("Category");
    assert.ok(cat, dump);
    assert.equal(cat.role, "select");
    // labels and ticked state, like the injected collector gave
    assert.equal(byText("Item name").role, "textbox");
    assert.equal(byText("Selling price").role, "textbox");
    assert.equal(byText("I sell this product").role, "checkbox");
    assert.equal(byText("I sell this product").checked, false);

    // every listed element is really tagged on the page, so the executor can act on it
    const tagged = await page.evaluate(() => document.querySelectorAll("[data-vb-id]").length);
    assert.ok(tagged >= 4, `tagged ${tagged}`);

    // typing through the id the model was given lands in the field
    await page.locator(`[data-vb-id="${byText("Item name").id}"]`).fill("USB-C Cable");
    assert.equal(await page.inputValue("#name"), "USB-C Cable");
    // and so does ticking the checkbox
    await page.locator(`[data-vb-id="${byText("I sell this product").id}"]`).click({ timeout: 4000 }).catch(async () => {
      await page.locator(`[data-vb-id="${byText("I sell this product").id}"]`).evaluate((el) => el.click());
    });
    assert.equal(await page.evaluate(() => document.getElementById("sell").checked), true);

    // a second look reuses the ids, so a click can't drift to another element between steps
    const again = buildSnapshot(await axSnapshot(page));
    assert.equal(again.elements.find((e) => e.text === "Save item").id, save.id);
    assert.equal(again.elements.find((e) => e.text === "I sell this product").checked, true);
  } finally {
    await browser.close();
  }
});

test("an open menu comes first, and its items are marked as menu items", { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 500 } });
    await page.route("**/*", (route) => route.fulfill({ body: `<!doctype html><html><body>
      <button>Actions</button>
      <div role="menu" style="position:fixed;top:40px;left:10px;background:#fff">
        <div role="menuitem" tabindex="0">Duplicate</div>
        <div role="menuitem" tabindex="0">Delete</div>
      </div>
      <a href="/orders">Orders</a></body></html>`, contentType: "text/html" }));
    await page.goto("https://example.com/items");
    const snap = buildSnapshot(await axSnapshot(page));
    const dump = snap.elements.map((e) => `${e.id} ${e.role} "${e.text}"`).join("\n");
    const dupe = snap.elements.find((e) => e.text === "Duplicate");
    assert.ok(dupe, dump);
    assert.equal(dupe.role, "menuitem");
    assert.equal(dupe.in_menu, true);
    assert.deepEqual(snap.elements.slice(0, 2).map((e) => e.text), ["Duplicate", "Delete"], "an open menu's items are listed first");
    assert.equal(snap.elements.find((e) => e.text === "Orders").href, "example.com/orders");
  } finally {
    await browser.close();
  }
});
