/**
 * Events: what the page itself reported, rather than what a script injected into it guessed.
 *
 * A DevTools session per tab listens for the browser's own notifications — an alert or confirm box
 * opening, a download starting, a tab opening, a navigation, a page error, and a request that came
 * back 4xx/5xx (with the server's message, which is usually the reason a form refused to save).
 *
 * Why this and not more injected scripts: a script that watches the DOM only sees text that landed
 * in the document, and sites that block in-page scripts (Yelp, TripAdvisor) show it nothing at all.
 * These events come over the DevTools connection, so they arrive whether the page cooperates or not,
 * and they are the one channel a page can't rewrite.
 */
const MAX = 40; // per tab; older entries fall off
const BODY_CHARS = 240;

const ASSET = /^(?:image|font|stylesheet|script|media|manifest|other|preflight|ping|cspviolationreport|signedexchange)$/i;
const NOISY = /^(?:chrome-extension|chrome-untrusted|devtools|https?:\/\/(?:[^/]*\.)?(?:doubleclick|googletagmanager|google-analytics|facebook\.net|sentry\.io))/i;

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const hostPath = (url) => {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.hostname.replace(/^www\./, "")}${path}`.slice(0, 90);
  } catch {
    return clip(url, 60);
  }
};

/** The server's own words, from a JSON error body or a short text one. "" when it isn't useful. */
export function errorText(body) {
  const raw = String(body || "").trim();
  if (!raw) return "";
  try {
    const j = JSON.parse(raw);
    for (const k of ["message", "error", "error_description", "detail", "title", "reason"]) {
      const v = j?.[k];
      if (typeof v === "string" && v.trim()) return clip(v, BODY_CHARS);
      if (v && typeof v === "object" && typeof v.message === "string") return clip(v.message, BODY_CHARS);
    }
    if (Array.isArray(j?.errors) && typeof j.errors[0]?.message === "string") return clip(j.errors[0].message, BODY_CHARS);
  } catch {}
  // HTML or plain text: strip tags and collapse, and keep it only if it's short enough to be a message
  const text = raw.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text && text.length <= 600 ? clip(text, BODY_CHARS) : "";
}

/**
 * One DevTools notification as an event, or null when it isn't worth telling the model about.
 * Pure, so the interesting cases can be tested without a browser.
 * @returns {{kind: string, text: string, wantBody?: boolean, requestId?: string, url?: string} | null}
 */
export function classifyEvent(method, params = {}) {
  switch (method) {
    case "Page.javascriptDialogOpening": {
      const kind = params.type === "beforeunload" ? "leave-page prompt" : `${params.type || "dialog"} box`;
      return { kind: "dialog", text: `${kind}: "${clip(params.message, 160)}"` };
    }
    case "Page.windowOpen":
      return params.url && params.url !== "about:blank" ? { kind: "new-tab", text: `opened a new tab: ${clip(params.url, 120)}` } : null;
    case "Page.downloadWillBegin":
      return { kind: "download", text: `a download started: ${clip(params.suggestedFilename || "a file", 80)}` };
    case "Page.frameNavigated": {
      const frame = params.frame || {};
      if (frame.parentId) return null; // a frame inside the page, not the page
      if (!/^https?:/i.test(frame.url || "")) return null;
      return { kind: "navigated", text: `the page went to ${hostPath(frame.url)}` };
    }
    case "Runtime.exceptionThrown": {
      const d = params.exceptionDetails || {};
      const text = d.exception?.description || d.text || "";
      if (!text || NOISY.test(String(d.url || ""))) return null;
      return { kind: "page-error", text: `a script on the page failed: ${clip(text, 160)}` };
    }
    case "Log.entryAdded": {
      const e = params.entry || {};
      if (e.level !== "error") return null;
      if (NOISY.test(String(e.url || ""))) return null;
      return { kind: "page-error", text: `the page logged an error: ${clip(e.text, 160)}` };
    }
    case "Network.responseReceived": {
      const r = params.response || {};
      const type = String(params.type || "");
      if (!r.status || r.status < 400) return null;
      if (ASSET.test(type)) return null; // a missing image or analytics call is not news
      if (NOISY.test(String(r.url || ""))) return null;
      // 401/403 from an ad or tracking host is routine; from the page itself it matters
      if ((r.status === 401 || r.status === 403) && !/document|xhr|fetch/i.test(type)) return null;
      const what = type.toLowerCase() === "document" ? "the page" : `${type.toLowerCase()} request`;
      return {
        kind: "request-failed",
        text: `HTTP ${r.status} for ${what} ${hostPath(r.url)} (${r.mimeType || "unknown type"})`,
        requestId: params.requestId,
        url: r.url,
        // the body of a failed form submit is the actual reason it refused: worth reading
        wantBody: /xhr|fetch/i.test(type) && /json|text|html/i.test(r.mimeType || ""),
      };
    }
    case "Network.loadingFailed": {
      const err = String(params.errorText || "");
      if (!err || /ERR_ABORTED|cancelled|NS_BINDING_ABORTED/i.test(err)) return null;
      return { kind: "request-failed", text: `a request failed: ${clip(err, 80)}` };
    }
    default:
      return null;
  }
}

const SESSIONS = new WeakMap(); // page -> { session, entries, seq, pending }

function push(rec, e) {
  if (!e) return null;
  const entry = { ...e, seq: ++rec.seq, at: Date.now() };
  rec.entries.push(entry);
  if (rec.entries.length > MAX) rec.entries.splice(0, rec.entries.length - MAX);
  return entry;
}

/** Record one DevTools notification on a tab (no-op when that tab isn't being listened to). */
export function recordEvent(page, method, params = {}) {
  const rec = SESSIONS.get(page);
  if (!rec) return null;
  return push(rec, classifyEvent(method, params));
}

const withTimeout = (p, ms, fallback = null) =>
  Promise.race([Promise.resolve(p).catch(() => fallback), new Promise((r) => setTimeout(() => r(fallback), ms))]);

/**
 * Start listening on a tab (once per tab; cheap to call every step). Returns the record, or a record
 * that stays empty when DevTools can't be reached — a missing event stream must never fail a step.
 */
export async function ensureEvents(page) {
  if (!page || page.isClosed?.()) return null;
  const had = SESSIONS.get(page);
  if (had) return had;
  const rec = { entries: [], seq: 0, pending: new Map(), session: null };
  SESSIONS.set(page, rec);
  let session;
  try {
    session = await page.context().newCDPSession(page);
  } catch {
    return rec;
  }
  rec.session = session;
  await Promise.allSettled([
    session.send("Page.enable"),
    session.send("Log.enable"),
    session.send("Runtime.enable"),
    session.send("Network.enable"),
  ]);
  session.on("Page.javascriptDialogOpening", (p) => recordEvent(page, "Page.javascriptDialogOpening", p));
  session.on("Page.windowOpen", (p) => recordEvent(page, "Page.windowOpen", p));
  session.on("Page.downloadWillBegin", (p) => recordEvent(page, "Page.downloadWillBegin", p));
  session.on("Page.frameNavigated", (p) => recordEvent(page, "Page.frameNavigated", p));
  session.on("Runtime.exceptionThrown", (p) => recordEvent(page, "Runtime.exceptionThrown", p));
  session.on("Log.entryAdded", (p) => recordEvent(page, "Log.entryAdded", p));
  session.on("Network.responseReceived", (p) => {
    const e = recordEvent(page, "Network.responseReceived", p);
    if (e?.wantBody) rec.pending.set(p.requestId, e);
  });
  session.on("Network.loadingFinished", (p) => {
    const e = rec.pending.get(p.requestId);
    if (!e) return;
    rec.pending.delete(p.requestId);
    // the body arrives after the event, so the line is completed in place
    withTimeout(session.send("Network.getResponseBody", { requestId: p.requestId }), 1500)
      .then((r) => {
        if (!r?.body) return;
        const text = errorText(r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body);
        if (text) e.text = `${e.text} — the server said: "${text}"`;
      })
      .catch(() => {});
  });
  session.on("Network.loadingFailed", (p) => recordEvent(page, "Network.loadingFailed", p));
  page.once("close", () => {
    rec.pending.clear();
    withTimeout(session.detach(), 1000).catch(() => {});
  });
  return rec;
}

/** Where the event list is now; pass this back to eventsSince() after a step. */
export function markEvents(page) {
  return SESSIONS.get(page)?.seq || 0;
}

/** Event lines since a mark, oldest first. Never more than 8, so one busy step can't fill the prompt. */
export function eventsSince(page, mark = 0) {
  const rec = SESSIONS.get(page);
  if (!rec) return [];
  const out = [];
  for (const e of rec.entries) {
    if (e.seq <= mark) continue;
    if (out.includes(e.text)) continue; // the same 404 retried five times is one line
    out.push(e.text);
  }
  return out.slice(-8);
}

/** The events of several tabs (a step can move between them), newest last, deduped. */
export function eventsSinceMany(marks = []) {
  const out = [];
  for (const [page, mark] of marks) for (const t of eventsSince(page, mark)) if (!out.includes(t)) out.push(t);
  return out.slice(-8);
}

/** " · " joined, for a step's detail line. "" when nothing happened. */
export const eventText = (lines = []) => lines.join("; ");
