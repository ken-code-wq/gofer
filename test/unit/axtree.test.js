import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAxRecords, goferRole, SHOW_ROLES } from "../../src/axtree.js";

// The shapes come from Accessibility.getFullAXTree and DOMSnapshot.captureSnapshot.
const ax = (nodeId, role, name, extra = {}) => ({ nodeId, role: { value: role }, name: { value: name }, ...extra });
// DevTools sends one string table per snapshot and every name is an index into it
const domDoc = (entries) => {
  const strings = [];
  const idx = (s) => {
    const i = strings.indexOf(s);
    if (i >= 0) return i;
    strings.push(s);
    return strings.length - 1;
  };
  return {
    strings,
    documents: [
      {
        title: idx("Items"),
        nodes: {
          nodeName: entries.map((e) => idx(e.tag)),
          nodeType: entries.map(() => 1),
          backendNodeId: entries.map((e) => e.backend),
          attributes: entries.map((e) => (e.attrs ?? []).map(idx)),
        },
        layout: { nodeIndex: entries.map((_, i) => i), bounds: entries.map((e) => e.bounds ?? [0, 0, 100, 30]) },
      },
    ],
  };
};

test("a control's role comes from the accessibility tree, not its tag", () => {
  const doc = domDoc([
    { tag: "DIV", backend: 1, attrs: ["role", "button"] },
    { tag: "SELECT", backend: 2 },
    { tag: "INPUT", backend: 3, attrs: ["type", "number"] },
  ]);
  const { records } = buildAxRecords({
    axNodes: [ax("1", "button", "Add item", { backendDOMNodeId: 1 }), ax("2", "combobox", "Category", { backendDOMNodeId: 2 }), ax("3", "spinbutton", "Selling price", { backendDOMNodeId: 3 })],
    domDocs: doc.documents, strings: doc.strings,
    viewport: { width: 1200, height: 800 },
    url: "https://example.com/items",
  });
  assert.deepEqual(
    records.map((r) => `${r.role}|${r.text}|${r.tag}`),
    ["button|Add item|div", "select|Category|select", "textbox|Selling price|input"],
  );
  assert.equal(goferRole("gridcell"), "clickable");
  for (const r of records) assert.ok(SHOW_ROLES.has(r.role) || r.role === "select" || r.role === "clickable");
});

test("junk is dropped: ignored nodes, plain text, hidden boxes, disabled controls", () => {
  const doc = domDoc([
    { tag: "SPAN", backend: 1 },
    { tag: "BUTTON", backend: 2 },
    { tag: "BUTTON", backend: 3 },
    { tag: "BUTTON", backend: 4, bounds: [0, 0, 1, 1] },
    { tag: "INPUT", backend: 5, attrs: ["type", "checkbox"], bounds: [0, 0, 0, 0] },
  ]);
  const { records } = buildAxRecords({
    axNodes: [
      ax("1", "statictext", "Some page text", { backendDOMNodeId: 1 }),
      ax("2", "button", "Save", { backendDOMNodeId: 2, ignored: true }),
      ax("3", "button", "Delete", { backendDOMNodeId: 3, properties: [{ name: "disabled", value: { value: true } }] }),
      ax("4", "button", "", { backendDOMNodeId: 4 }),
      // a styled checkbox: the real input is shrunk to nothing and must survive
      ax("5", "checkbox", "I sell this product", { backendDOMNodeId: 5 }),
    ],
    domDocs: doc.documents, strings: doc.strings,
    viewport: { width: 1200, height: 800 },
    url: "https://example.com/items",
  });
  assert.deepEqual(records.map((r) => r.text), ["I sell this product"]);
});

test("the element list keeps the shape the rest of Gofer acts on", () => {
  const doc = domDoc([
    { tag: "A", backend: 1, attrs: ["href", "/orders/new"], bounds: [10, 2000, 120, 20] },
    { tag: "INPUT", backend: 2, attrs: ["name", "amount", "placeholder", "0.00"], bounds: [10, 100, 200, 30] },
    { tag: "INPUT", backend: 3, attrs: ["type", "checkbox", "checked", ""], bounds: [10, 140, 16, 16] },
    { tag: "SELECT", backend: 4, bounds: [10, 180, 200, 30] },
    { tag: "LI", backend: 5, attrs: ["role", "option"] },
    { tag: "DIV", backend: 6, attrs: ["role", "menu"] },
    { tag: "LI", backend: 7, attrs: ["role", "menuitem"] },
  ]);
  const { records, tag } = buildAxRecords({
    axNodes: [
      ax("1", "link", "New order", { backendDOMNodeId: 1 }),
      ax("2", "textbox", "", { backendDOMNodeId: 2 }),
      ax("3", "checkbox", "I sell this product", { backendDOMNodeId: 3, properties: [{ name: "checked", value: { value: true } }] }),
      ax("4", "combobox", "Category", { backendDOMNodeId: 4, childIds: ["5"] }),
      ax("5", "option", "Utilities", { backendDOMNodeId: 5, parentId: "4" }),
      ax("6", "menu", "", { backendDOMNodeId: 6, childIds: ["7"] }),
      ax("7", "menuitem", "Duplicate", { backendDOMNodeId: 7, parentId: "6" }),
    ],
    domDocs: doc.documents, strings: doc.strings,
    viewport: { width: 1200, height: 800, scrollY: 0 },
    url: "https://example.com/items",
  });
  const by = Object.fromEntries(records.map((r) => [r.text || r.placeholder, r]));
  assert.equal(by["New order"].href, "example.com/orders/new");
  assert.equal(by["New order"].inViewport, false, "2000px down is below the fold");
  assert.equal(by["0.00"].inputName, "amount");
  assert.equal(by["0.00"].role, "textbox");
  assert.equal(by["I sell this product"].checked, true);
  assert.equal(by["Category"].role, "select");
  assert.equal(by["Duplicate"].popup, true, "a menu item is inside an open popup");
  assert.equal(records.some((r) => r.text === "Utilities"), false, "a native select's options aren't controls");
  // every element DevTools will be asked to tag has an id the executor can use
  assert.deepEqual(tag.map((t) => t.id), records.map((r) => r.id));
  for (const r of records) assert.match(r.id, /^e\d+$/);
});

test("ids already on the page are kept, so a click still lands on the same element", () => {
  const doc = domDoc([
    { tag: "BUTTON", backend: 1, attrs: ["data-vb-id", "e07"] },
    { tag: "BUTTON", backend: 2 },
  ]);
  const { records, tag } = buildAxRecords({
    axNodes: [ax("1", "button", "Save", { backendDOMNodeId: 1 }), ax("2", "button", "Cancel", { backendDOMNodeId: 2 })],
    domDocs: doc.documents, strings: doc.strings,
    viewport: { width: 1200, height: 800 },
    url: "https://example.com/",
  });
  assert.equal(records[0].id, "e07");
  assert.equal(records[1].id, "e08", "a new id never collides with one already on the page");
  assert.deepEqual(tag, [{ backendNodeId: 2, id: "e08" }], "only untagged elements are written to");
});

test("a page with nothing to act on yields no records, so the caller falls back", () => {
  const doc = domDoc([{ tag: "H1", backend: 1 }]);
  const { records } = buildAxRecords({ axNodes: [ax("1", "heading", "Dashboard")], domDocs: doc.documents, strings: doc.strings, viewport: { width: 1200, height: 800 } });
  assert.deepEqual(records, []);
  assert.deepEqual(buildAxRecords().records, []);
});
