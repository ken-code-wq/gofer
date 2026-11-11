/**
 * Browser management: launch a headed Playwright Chromium with a persistent profile
 * (so it feels like "your browser"), or attach to a running Chrome via --cdp ws://...
 * Tracks tabs and exposes the active page.
 */
import { execFile } from "node:child_process";
import { startCdpProxy } from "./cdp-proxy.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { installOverlay } from "./overlay.js";
import { collectElementsInPage, buildSnapshot } from "./snapshot.js";
import { axSnapshot } from "./axtree.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Runs in every page: tells the server when this tab is the one you're looking at.
const FOCUS_HOOK = `(() => {
  if (window.top !== window || window.__vbFocusHook) return;
  window.__vbFocusHook = true;
  const ping = (e) => { if (document.visibilityState === "visible" && document.hasFocus()) window.__vbFocused?.(e?.type || "").catch?.(() => {}); };
  addEventListener("focus", ping);
  document.addEventListener("visibilitychange", (e) => setTimeout(() => ping(e), 60)); // switching tabs shows this one
  addEventListener("pointerdown", ping, true);
})()`;

/**
 * The tab the attached browser's front window shows, from AppleScript (Dia, Arc, Chrome, Brave,
 * Edge all support "active tab"). -> { url, name } or null. macOS only; 1.5 s cap.
 */
export function frontTab() {
  const app = process.env.VB_BROWSER_APP;
  if (!app || process.platform !== "darwin") return Promise.resolve(null);
  const script = `tell application "${app.replace(/"/g, "")}"
    if (count of windows) is 0 then return ""
    set t to active tab of front window
    set u to ""
    try
      set u to URL of t
    end try
    if u is missing value then set u to ""
    if u is "" then
      try
        set u to (execute t javascript "location.href")
      end try
      if u is missing value then set u to ""
    end if
    set n to ""
    try
      set n to (name of t)
    on error
      try
        set n to (title of t)
      end try
    end try
    return u & linefeed & n
  end tell`;
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", script], { timeout: 4000 }, (err, out) => {
      if (err) {
        if (!frontTab.warned) console.warn(`couldn't ask ${app} for its current tab: ${err.killed ? "timed out" : `${err.code} ${String(err.message).replace(/\s+/g, " ").slice(-200)}`}`);
        frontTab.warned = true;
        return resolve(null);
      }
      const [url = "", name = ""] = String(out).replace(/\n$/, "").split("\n");
      resolve(url || name ? { url, name } : null);
    });
  });
}

// Browser-internal pages (Dia's chat panel, extensions, DevTools) aren't tabs you work in.
const followable = (page) => !/^(?:chrome-extension|chrome-untrusted|devtools):/.test(page.url());

export const DEFAULT_PROFILE_DIR = process.env.BROWSER_PROFILE_DIR || path.join(__dirname, "..", ".browser-profile");

const within = (promise, ms, fallback) =>
  Promise.race([Promise.resolve(promise).catch(() => fallback), new Promise((r) => setTimeout(() => r(fallback), ms))]);

export class BrowserManager {
  constructor() {
    this.context = null;
    this.browser = null;
    this.active = null; // the tab the agent works in
    // The tab you're looking at. The agent works in `active`, which is often a background tab; only
    // show() (Show / Take over / picking a tab in the panel) changes what you see.
    this.shown = null;
    this.pages = [];
    this.listeners = new Set();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  _emit() {
    if (this.proxy && this.active !== this._rendering) {
      this._rendering = this.active;
      this._keepRendering(this.active);
    }
    for (const fn of this.listeners) fn(this);
  }

  async launch({ headless = false, cdp = null, profileDir = DEFAULT_PROFILE_DIR, startUrl = "about:blank" } = {}) {
    if (cdp) {
      // Sleeping tabs never answer and would stall connectOverCDP forever: go through the relay.
      let endpoint = cdp;
      if (/^https?:/.test(cdp)) {
        this.proxy = await startCdpProxy(cdp, { log: (m) => console.log(m) });
        endpoint = this.proxy.wsUrl;
      }
      this.browser = await chromium.connectOverCDP(endpoint, { timeout: 90000 });
      this.context = this.browser.contexts()[0] || (await this.browser.newContext());
    } else {
      this.context = await chromium.launchPersistentContext(profileDir, {
        headless,
        viewport: headless ? { width: 1280, height: 900 } : null,
        args: headless ? [] : ["--window-size=1280,900", "--window-position=40,40"],
        ignoreDefaultArgs: ["--enable-automation"],
      });
    }
    await this.context.addInitScript(installOverlay);
    // Attached browsers: follow the tab you're looking at (pages report when they get focus). The
    // built-in Chromium makes every tab look focused, so there the agent stays where it is.
    if (this.proxy) {
      await this.context.exposeBinding("__vbFocused", ({ page }, kind) => this._focused(page, kind)).catch(() => {});
      await this.context.addInitScript(FOCUS_HOOK);
    }

    this.context.on("page", (page) => this._track(page));
    for (const p of this.context.pages()) this._track(p);
    if (this.pages.length === 0) await this.context.newPage();
    this.active = this.pages[this.pages.length - 1];
    this.shown = this.active;
    if (cdp) await this.syncActive().catch(() => {}); // start on the tab you're looking at
    if (startUrl && startUrl !== "about:blank") {
      await this.active.goto(startUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    }
    this._emit();
    return this;
  }

  _track(page) {
    if (this.pages.includes(page)) return;
    this.pages.push(page);
    // A tab that appears isn't necessarily one to work in: attached browsers wake sleeping tabs at any
    // time. Tabs the agent opens are made active by whoever opened them (open_new_tab, a click).
    if (!this.active || this.active.isClosed()) this.active = page;
    if (this.proxy) page.evaluate(FOCUS_HOOK).catch(() => {}); // tabs that were open before we connected
    page.on("close", () => {
      this.pages = this.pages.filter((p) => p !== page);
      if (this.active === page) this.active = this.pages[this.pages.length - 1] || null;
      if (this.shown === page) this.shown = null;
      this._emit();
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) this._emit();
    });
    this._emit();
  }

  /** Attached browsers: the agent's tab keeps rendering even if the window is behind other apps. */
  async _keepRendering(page) {
    if (!page || page.isClosed()) return;
    const id = await this._targetId(page);
    if (!id) return;
    if (this.active === page) {
      if (this._renderingPage && this._renderingPage !== page) this._left = { page: this._renderingPage, until: Date.now() + 400 };
      this._renderingPage = page;
      this._emuSince(page);
      this.proxy.keepRendering(id);
    }
  }

  /**
   * A tab watched live in the panel keeps rendering too, even in the background (`slot`: one per
   * panel window; `page` null stops). The built-in Chromium renders every tab anyway.
   */
  async watchRendering(slot, page) {
    this.watched ??= new Map();
    const prev = this.watched.get(slot);
    if (page) this.watched.set(slot, page);
    else this.watched.delete(slot);
    if (!this.proxy) return;
    if (prev && prev !== page && !this._emulated(prev)) this._left = { page: prev, until: Date.now() + 400 };
    if (page && page !== prev) this._emuSince(page);
    const id = page && !page.isClosed() ? await this._targetId(page) : null;
    this.proxy.keepRendering(id, `live:${slot}`);
  }

  _emuSince(page) {
    (this._emuStart ??= new WeakMap()).set(page, Date.now());
  }

  /** Is this tab kept rendering (the agent's tab, or one watched live)? It then looks focused on its own. */
  _emulated(page) {
    return page === this._renderingPage || [...(this.watched?.values() || [])].includes(page);
  }

  /** DevTools target id of a page (cached). */
  async _targetId(page) {
    this.targetIds ??= new WeakMap();
    let id = this.targetIds.get(page);
    if (!id) {
      const s = await this.context.newCDPSession(page).catch(() => null);
      id = (await s?.send("Target.getTargetInfo").catch(() => null))?.targetInfo?.targetId;
      s?.detach().catch(() => {});
      if (id) this.targetIds.set(page, id);
    }
    return id || null;
  }

  /**
   * A page reported focus (`kind`: focus | visibilitychange | pointerdown). It's the tab you're
   * looking at; while a goal runs (canFollow() false) the agent stays on its own tab.
   */
  _focused(page, kind = "") {
    if (page.isClosed() || !this.pages.includes(page) || !followable(page)) return;
    // Moving the "keep rendering" emulation off a tab makes it fire focus/visibility events itself;
    // ignore that tab for a moment so two tabs can't keep handing it back and forth.
    if (page === this._left?.page && Date.now() < this._left.until) return;
    // The agent's background tab (and a tab watched live) is kept "focused" by emulation and can
    // report focus on its own; only a click in it or it becoming visible means you're looking at it.
    // Turning the emulation on makes the tab look visible for a moment too.
    const fresh = Date.now() - (this._emuStart?.get(page) || 0) < 1500;
    const emulated = this._emulated(page) && page !== this.shown && (kind === "focus" || (kind === "visibilitychange" && fresh));
    let changed = false;
    if (!emulated && this.shown !== page) (this.shown = page), (changed = true);
    if (page !== this.active && !emulated && !(this.canFollow && !this.canFollow())) (this.active = page), (changed = true);
    if (changed) this._emit();
  }

  /**
   * Make `active` the tab you're on in the browser: the one its front window shows (asked via
   * AppleScript), else another tab that has focus. Sleeping tabs can't hold it up.
   */
  async syncActive() {
    const next = await this._frontPage();
    if (next && next !== this.shown) (this.shown = next), this._emit();
    if (this.canFollow && !this.canFollow()) return this.active;
    if (next && next !== this.active) {
      this.active = next;
      this._emit();
    }
    return this.active;
  }

  /** The tab you're looking at, asked fresh where the browser can tell (attached browsers). */
  async visiblePage() {
    const p = await this._frontPage().catch(() => null);
    if (p && p !== this.shown) (this.shown = p), this._emit();
    const live = (x) => x && !x.isClosed() && this.pages.includes(x);
    return live(this.shown) ? this.shown : this.page;
  }

  /** Is the agent's tab the one you're looking at? */
  isShown(page = this.active) {
    return Boolean(page) && page === this.shown;
  }

  /** The tab the browser's front window shows, or null if it can't tell. */
  async _frontPage() {
    // The built-in Chromium makes every tab look visible and focused: what you see is what was last shown.
    if (!this.proxy) return this.shown && !this.shown.isClosed() ? this.shown : null;
    const live = this.pages.filter((p) => !p.isClosed() && followable(p));
    let next = null;
    const shown = await frontTab();
    if (shown) {
      const titles = shown.url ? [] : await Promise.all(live.map((p) => within(p.title(), 400, "")));
      next = (shown.url && live.find((p) => p.url() === shown.url)) || (shown.name && live.find((_, i) => titles[i] === shown.name));
    }
    if (!next && !shown) {
      // The agent's own tab always looks focused (it's kept rendering), so look for another one.
      const states = await Promise.all(
        live.map((p) => within(p.evaluate(() => document.visibilityState === "visible" && document.hasFocus()), 500, false)),
      );
      next = live.find((p, i) => p !== this.active && !this._emulated(p) && states[i]);
    }
    return next || null;
  }

  get page() {
    if (!this.active || this.active.isClosed()) this.active = this.pages.find((p) => !p.isClosed()) || null;
    return this.active;
  }

  async ensurePage() {
    if (!this.page) {
      await this.context.newPage();
    }
    return this.page;
  }

  /**
   * Work in this tab from now on. It stays in the background unless `show` is set: only an
   * explicit request from you (Show, Take over, picking a tab in the panel) changes what you see.
   */
  async setActive(page, { show = false } = {}) {
    this.active = page;
    if (show) return this.show(page);
    this._emit();
  }

  /** Bring a tab to the front of the browser (you asked to see it). */
  async show(page = this.active) {
    if (!page || page.isClosed()) return;
    await page.bringToFront().catch(() => {});
    this.shown = page;
    this._emit();
  }

  /**
   * A new tab for the agent. In the background (CDP Target.createTarget, background: true, works in
   * Chromium-based browsers) so the tab you're looking at doesn't change; a plain new page otherwise.
   */
  async newTab({ background = true } = {}) {
    if (background) {
      const p = await this._backgroundTab().catch(() => {
        this._bsession = null; // the browser connection may have been replaced: open a new session next time
        return null;
      });
      if (p) return p;
    }
    return this.context.newPage();
  }

  async _backgroundTab() {
    const b = this.browser || this.context.browser?.();
    if (!b?.newBrowserCDPSession) return null;
    this._bsession ??= await b.newBrowserCDPSession();
    const before = new Set(this.pages);
    const { targetId } = await this._bsession.send("Target.createTarget", { url: "about:blank", background: true });
    for (let i = 0; i < 100; i++) {
      for (const p of this.pages) if (!before.has(p) && (await this._targetId(p)) === targetId) return p;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  /**
   * A link the agent clicked opened a tab and the browser put it in front of you: show the tab you
   * were looking at again. Attached browsers only (the built-in one has no front tab to restore).
   */
  async keepShown(prev, opened) {
    if (!this.proxy || !prev || prev === opened || prev.isClosed()) return;
    const front = await this._frontPage().catch(() => null);
    if (front === opened) {
      await prev.bringToFront().catch(() => {});
      this.shown = prev;
      this._emit();
    }
  }

  /**
   * Open tabs for "@" mentions. Returns at once with the icons already known; a sleeping tab can't
   * hold the list up (title capped at 400 ms). Missing icons load in the background and onIcons()
   * is called once they're in, so the picker can repaint.
   */
  async tabList({ onIcons } = {}) {
    const live = this.pages.filter((p) => !p.isClosed());
    this.pageIcons ??= new WeakMap(); // page -> { origin, icon }
    const originOf = (u) => { try { return new URL(u).origin; } catch { return u; } };
    const known = (p) => { const k = this.pageIcons.get(p); return k && k.origin === originOf(p.url()) ? k : null; };
    const tabs = await Promise.all(
      live.map(async (p, i) => ({
        index: i,
        title: await within(p.title(), 400, ""),
        url: p.url(),
        active: p === this.active,
        shown: p === this.shown,
        icon: known(p)?.icon ?? null,
      })),
    );
    const missing = live.filter((p) => !known(p));
    if (missing.length) {
      Promise.all(
        missing.map(async (p) => {
          const origin = originOf(p.url());
          this.pageIcons.set(p, { origin, icon: await within(this.favicon(p), 4000, null) });
        }),
      ).then(() => onIcons?.(), () => {});
    }
    return tabs;
  }

  /**
   * The tab's favicon as a data: URL. Fetched through the browser context (its cookies, so
   * localhost and signed-in sites work), cached per icon URL, ignored if large or slow.
   */
  async favicon(page) {
    const href = await page
      .evaluate(() => {
        if (!/^https?:/.test(location.protocol)) return null;
        const links = [...document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]')];
        const best = links.find((l) => /svg/.test(l.type) || /(^|\s)(16|32)x/.test(l.sizes?.value || "")) || links[0];
        return best ? best.href : `${location.origin}/favicon.ico`;
      })
      .catch(() => null);
    if (!href) return null;
    if (href.startsWith("data:")) return href.length < 150_000 ? href : null;
    this.iconCache ??= new Map();
    if (this.iconCache.has(href)) return this.iconCache.get(href);
    let icon = null;
    try {
      const res = await this.context.request.get(href, { timeout: 2500, failOnStatusCode: false, maxRedirects: 3 });
      const body = await res.body();
      let type = (res.headers()["content-type"] || "").split(";")[0].trim();
      if (!type.startsWith("image/")) type = /\.svg(\?|$)/.test(href) ? "image/svg+xml" : /\.png(\?|$)/.test(href) ? "image/png" : "image/x-icon";
      if (res.ok() && body.length > 0 && body.length < 100_000) icon = `data:${type};base64,${body.toString("base64")}`;
    } catch {
      icon = null;
    }
    this.iconCache.set(href, icon);
    return icon;
  }

  tabInfo() {
    return this.pages.map((p, i) => ({ index: i, url: p.url(), active: p === this.active }));
  }

  /** URL of the active page, or null (sync; used to record what an action led to). */
  currentUrl() {
    try {
      return this.active && !this.active.isClosed() ? this.active.url() : null;
    } catch {
      return null;
    }
  }

  /** Snapshot the active page, or `page` (URL, title, compact element list, search box, site). */
  async snapshot(page = null) {
    page ||= await this.ensurePage();
    try {
      await page.waitForLoadState("domcontentloaded", { timeout: 1500 }).catch(() => {});
      // the browser's own accessibility tree first (see axtree.js); the injected collector is the
      // fallback for pages DevTools can't describe, or that have almost nothing to act on
      let data = await axSnapshot(page).catch(() => null);
      if (!data || data.elements.length < 5) data = await page.evaluate(collectElementsInPage);
      return buildSnapshot(data, { tabs: this.tabInfo() });
    } catch (err) {
      // e.g. navigation in progress; return a minimal snapshot
      return buildSnapshot({ url: page.url(), title: "", scrollY: 0, scrollHeight: 0, viewportHeight: 0, elements: [] }, { tabs: this.tabInfo(), error: String(err.message || err) });
    }
  }

  /** Call window.__vb.<fn>(...args) in the active page, swallowing errors. */
  async overlay(fn, ...args) {
    const page = this.page;
    if (!page) return;
    await page.evaluate(installOverlay).catch(() => {}); // no-op if already installed by the init script
    await page
      .evaluate(
        ([fn, args]) => {
          if (!window.__vb) return false;
          return window.__vb[fn](...args);
        },
        [fn, args],
      )
      .catch(() => {});
  }

  async close() {
    if (this.browser) {
      // Attached to the user's own browser: only disconnect. Closing its context would close their tabs.
      await this.browser.close().catch(() => {});
      this.proxy?.close();
      return;
    }
    await this.context?.close().catch(() => {});
  }
}
