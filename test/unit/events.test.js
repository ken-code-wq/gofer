import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyEvent, errorText, eventsSince, markEvents, ensureEvents, recordEvent, eventText } from "../../src/events.js";

test("what the browser reports becomes one short line", () => {
  assert.deepEqual(classifyEvent("Page.javascriptDialogOpening", { type: "alert", message: "Selling price must be greater than 0" }), {
    kind: "dialog",
    text: 'alert box: "Selling price must be greater than 0"',
  });
  assert.equal(classifyEvent("Page.downloadWillBegin", { suggestedFilename: "invoice-1042.pdf" }).text, "a download started: invoice-1042.pdf");
  assert.equal(classifyEvent("Page.windowOpen", { url: "https://example.com/orders/new" }).text, "opened a new tab: https://example.com/orders/new");
  assert.equal(classifyEvent("Page.windowOpen", { url: "about:blank" }), null);
  assert.equal(classifyEvent("Page.frameNavigated", { frame: { url: "https://example.com/items", parentId: undefined } }).text, "the page went to example.com/items");
  assert.equal(classifyEvent("Page.frameNavigated", { frame: { url: "https://ads.example/x", parentId: "F1" } }), null, "a frame inside the page isn't the page");
});

test("a refused request keeps the server's reason", () => {
  const e = classifyEvent("Network.responseReceived", {
    requestId: "r1",
    type: "XHR",
    response: { status: 422, url: "https://example.com/api/items", mimeType: "application/json" },
  });
  assert.equal(e.kind, "request-failed");
  assert.equal(e.text, "HTTP 422 for xhr request example.com/api/items (application/json)");
  assert.equal(e.wantBody, true);
  // a missing image or a tracking pixel isn't news
  assert.equal(classifyEvent("Network.responseReceived", { type: "Image", response: { status: 404, url: "https://example.com/a.png", mimeType: "image/png" } }), null);
  assert.equal(classifyEvent("Network.responseReceived", { type: "Script", response: { status: 500, url: "https://example.com/a.js" } }), null);
  // a successful request is silent
  assert.equal(classifyEvent("Network.responseReceived", { type: "XHR", response: { status: 200, url: "https://example.com/ok" } }), null);
});

test("noise is dropped, real errors are kept", () => {
  assert.equal(classifyEvent("Network.loadingFailed", { errorText: "net::ERR_ABORTED", type: "XHR" }), null);
  assert.match(classifyEvent("Network.loadingFailed", { errorText: "net::ERR_NAME_NOT_RESOLVED" }).text, /a request failed: net::ERR_NAME_NOT_RESOLVED/);
  assert.equal(classifyEvent("Log.entryAdded", { entry: { level: "info", text: "hello" } }), null);
  assert.match(classifyEvent("Log.entryAdded", { entry: { level: "error", text: "Uncaught TypeError: x is undefined", url: "https://example.com/app.js" } }).text, /^the page logged an error: Uncaught TypeError/);
  assert.equal(classifyEvent("Runtime.exceptionThrown", { exceptionDetails: { text: "x", url: "https://www.google-analytics.com/analytics.js" } }), null);
});

test("the server's message out of a failed body", () => {
  assert.equal(errorText('{"message":"Selling price must be more than 0"}'), "Selling price must be more than 0");
  assert.equal(errorText('{"error":{"message":"Item name is required"}}'), "Item name is required");
  assert.equal(errorText('{"errors":[{"message":"Invalid GST rate"}]}'), "Invalid GST rate");
  assert.equal(errorText("<html><body><p>Category is required</p></body></html>"), "Category is required");
  assert.equal(errorText(""), "");
  // a whole page of HTML is not a message
  assert.equal(errorText("<html><body>" + "word ".repeat(400) + "</body></html>"), "");
});

test("a step's events, from a mark, deduped and capped", async () => {
  const page = {};
  await ensureEvents(page); // no DevTools behind this stub: an empty stream, never an error
  const m0 = markEvents(page);
  assert.deepEqual(eventsSince(page, m0), []);
  recordEvent(page, "Page.javascriptDialogOpening", { type: "alert", message: "Selling price must be greater than 0" });
  recordEvent(page, "Page.javascriptDialogOpening", { type: "alert", message: "Selling price must be greater than 0" });
  recordEvent(page, "Page.downloadWillBegin", { suggestedFilename: "invoice.pdf" });
  assert.deepEqual(eventsSince(page, m0), ['alert box: "Selling price must be greater than 0"', "a download started: invoice.pdf"]);
  // only what came after a new mark
  const m1 = markEvents(page);
  assert.deepEqual(eventsSince(page, m1), []);
  for (let i = 0; i < 12; i++) recordEvent(page, "Page.downloadWillBegin", { suggestedFilename: `file-${i}.pdf` });
  assert.equal(eventsSince(page, m0).length, 8, "a busy step can't fill the prompt");
  assert.equal(eventText(["a", "b"]), "a; b");
  assert.equal(eventText([]), "");
});

test("loadingFinished appends the server's error body onto the recorded event", async () => {
  const listeners = new Map();
  const session = {
    on: (ev, fn) => listeners.set(ev, fn),
    send: async (method) => {
      if (method === "Network.getResponseBody") return { body: JSON.stringify({ message: "Selling price must be positive" }), base64Encoded: false };
      return {};
    },
    detach: async () => {},
  };
  const page = { context: () => ({ newCDPSession: async () => session }), once: () => {} };
  await ensureEvents(page);
  const m = markEvents(page);
  listeners.get("Network.responseReceived")({
    requestId: "r42",
    type: "Fetch",
    response: { status: 422, url: "https://example.com/api/save", mimeType: "application/json" },
  });
  listeners.get("Network.loadingFinished")({ requestId: "r42" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(eventsSince(page, m), [
    'HTTP 422 for fetch request example.com/api/save (application/json) — the server said: "Selling price must be positive"',
  ]);
});
