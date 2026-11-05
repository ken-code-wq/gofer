/**
 * Perception from the browser's accessibility tree, instead of a script injected into the page.
 *
 * The old way ran `collectElementsInPage` inside the page: it walked the DOM with a selector list,
 * guessed roles from tag names and labelled things from whatever text happened to be nearby. It is
 * fast, but it is a guess, and a page that blocks in-page scripts shows it nothing at all.
 *
 * The browser already knows what every control is: its role, its accessible name (computed from the
 * label, aria-label, alt or title exactly as a screen reader gets it), whether it's ticked, disabled
 * or inside an open menu. That's what `Accessibility.getFullAXTree` returns. `DOMSnapshot` supplies
 * the tag, attributes and geometry in one more call, and each control is given the same
 * `data-vb-id` the rest of Gofer already acts on — so clicking, typing and form filling are unchanged.
 *
 * Anything that goes wrong here returns null and the caller falls back to the injected collector:
 * perception must never be the reason a task can't run.
 */
import { MAX_ELEMENT_TEXT } from "./constants.js";

/** Roles worth sending to the model: things you can click, type in or choose. */
export const SHOW_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "tab",
  "slider",
  "spinbutton",
  "treeitem",
  "gridcell",
]);

/** Containers whose contents are an open popup: those come first, as they did before. */
const POPUP_ROLES = new Set(["menu", "menubar", "listbox", "dialog", "alertdialog", "tooltip", "combobox"]);

/** Roles that are a real control even with no label (an unlabelled text box is still a text box). */
const BLANK_OK = new Set(["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton"]);

const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "select", "checkbox", "radio", "switch", "slider", "spinbutton"]);

const clean = (s, n = MAX_ELEMENT_TEXT) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

const pairUp = (flat = []) => {
  const out = {};
  for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
};

const prop = (node, name) => {
  const p = (node.properties || []).find((x) => x.name === name);
  const v = p?.value?.value;
  return v === undefined ? undefined : v;
};

/** The role Gofer acts on, from the accessibility role and the real tag. */
export function goferRole(axRole, tag = "", type = "") {
  if (axRole === "combobox") return tag === "select" ? "select" : "combobox";
  if (axRole === "spinbutton") return "textbox"; // a number field: type into it, don't drag it
  if (axRole === "gridcell") return "clickable";
  return SHOW_ROLES.has(axRole) ? axRole : "clickable";
}

/**
 * Turn the accessibility tree plus the DOM snapshot into the element records the rest of Gofer
 * expects. Pure, so the filtering and naming rules can be tested without a browser.
 *
 * @param {object} input
 * @param {object[]} input.axNodes  Accessibility.getFullAXTree().nodes
 * @param {object[]} input.domDocs  DOMSnapshot.captureSnapshot().documents
 * @param {string[]} input.strings  DOMSnapshot.captureSnapshot().strings (a shared table: the
 *                                  document's names, values and attributes are indices into it)
 * @param {{scrollX?: number, scrollY?: number, width?: number, height?: number}} input.viewport
 * @param {string} input.url
 * @returns {{records: object[], tag: {backendNodeId: number, id: string}[], nextId: number}}
 */
export function buildAxRecords({ axNodes = [], domDocs = [], strings = [], viewport = {}, url = "" } = {}) {
  // DevTools sends one shared string table per snapshot and every name is an index into it
  const S = (v) => (typeof v === "number" ? strings[v] ?? "" : String(v ?? ""));
  const geo = new Map(); // backendNodeId -> { tag, type, attrs, w, h, x, y, nodeType }
  let nextId = 1;
  for (const doc of domDocs) {
    const nodes = doc?.nodes || {};
    const backend = nodes.backendNodeId || [];
    const layout = doc?.layout || {};
    const bounds = new Map();
    (layout.nodeIndex || []).forEach((ni, k) => {
      const b = layout.bounds?.[k];
      if (b && backend[ni]) bounds.set(backend[ni], b);
    });
    for (let i = 0; i < backend.length; i++) {
      const bid = backend[i];
      if (!bid) continue;
      const attrs = pairUp((nodes.attributes?.[i] || []).map(S));
      const existing = attrs["data-vb-id"];
      if (existing) {
        const m = /^e(\d+)$/.exec(existing);
        if (m) nextId = Math.max(nextId, Number(m[1]) + 1);
      }
      if (geo.has(bid)) continue; // the main document wins over an iframe copy of the same node
      const b = bounds.get(bid) || [0, 0, 0, 0];
      geo.set(bid, {
        tag: S(nodes.nodeName?.[i]).toLowerCase(),
        type: String(attrs.type || "").toLowerCase(),
        attrs,
        nodeType: nodes.nodeType?.[i],
        existing: existing || "",
        x: b[0] || 0,
        y: b[1] || 0,
        w: b[2] || 0,
        h: b[3] || 0,
      });
    }
  }

  const byAxId = new Map(axNodes.map((n) => [n.nodeId, n]));
  const insidePopup = (node) => {
    let p = byAxId.get(node.parentId);
    for (let i = 0; p && i < 12; i++, p = byAxId.get(p.parentId)) {
      if (POPUP_ROLES.has(p.role?.value)) return true;
    }
    return false;
  };
  // a native <select>'s options are not visible until it opens: the select itself is the control
  const inNativeSelect = (node) => {
    let p = byAxId.get(node.parentId);
    for (let i = 0; p && i < 8; i++, p = byAxId.get(p.parentId)) {
      const g = geo.get(p.backendDOMNodeId);
      if (g?.tag === "select") return true;
    }
    return false;
  };

  const { scrollX = 0, scrollY = 0, width = 0, height = 0 } = viewport;
  const records = [];
  const tag = [];
  for (const node of axNodes) {
    if (node.ignored) continue;
    const axRole = String(node.role?.value || "");
    if (!SHOW_ROLES.has(axRole)) continue;
    if (axRole === "option" && inNativeSelect(node)) continue;
    const g = geo.get(node.backendDOMNodeId);
    if (!g || g.nodeType !== 1) continue; // no element behind it (a text node, or another frame)
    if (prop(node, "disabled") === true) continue;

    const role = goferRole(axRole, g.tag, g.type);
    const isInput = INPUT_ROLES.has(role);
    const toggle = ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role);
    // a styled checkbox keeps a real input that's shrunk to nothing: it's still the control (and
    // clicking it through the DOM works), so it's kept where other invisible nodes are dropped
    const tiny = g.w < 2 || g.h < 2;
    if (tiny && !toggle) continue;

    const name = clean(node.name?.value || node.description?.value || prop(node, "valuetext") || (isInput ? g.attrs.placeholder || g.attrs.name || "" : ""));
    if (!name && !BLANK_OK.has(axRole)) continue;

    const rect = { top: Math.round(g.y), left: Math.round(g.x) };
    const inViewport = g.w > 0 && g.h > 0 && g.y + g.h > scrollY && g.y < scrollY + height && g.x + g.w > scrollX && g.x < scrollX + width;
    // DevTools sends a ticked box as tristate "true"/"false", and a toggle button as a boolean
    const rawChecked = prop(node, "checked") ?? prop(node, "pressed");
    const checked = typeof rawChecked === "boolean" ? rawChecked : rawChecked === "true" ? true : rawChecked === "false" ? false : undefined;

    let href = "";
    if (g.tag === "a" && g.attrs.href) {
      try {
        const u = new URL(g.attrs.href, url);
        href = u.hostname.replace(/^www\./, "") + (u.pathname !== "/" ? u.pathname : "");
      } catch {}
    }

    const id = g.existing || `e${String(nextId++).padStart(2, "0")}`;
    if (!g.existing) tag.push({ backendNodeId: node.backendDOMNodeId, id });
    records.push({
      id,
      tag: g.tag,
      role,
      text: name,
      placeholder: clean(g.attrs.placeholder, 40),
      href,
      type: g.type,
      inputName: clean(g.attrs.name || g.attrs.id || "", 60),
      ...(checked === undefined ? {} : { checked }),
      inViewport,
      popup: insidePopup(node),
      ...rect,
    });
  }
  return { records, tag, nextId };
}

const within = (p, ms, fallback = null) => Promise.race([p.catch(() => fallback), new Promise((r) => setTimeout(() => r(fallback), ms))]);

/**
 * The page as the accessibility tree describes it, in the shape `buildSnapshot` already takes.
 * Null when DevTools can't answer: the caller then uses the injected collector.
 */
export async function axSnapshot(page) {
  if (process.env.VB_PERCEPTION === "dom") return null; // escape hatch: the old collector
  let session;
  try {
    session = await page.context().newCDPSession(page);
  } catch {
    return null;
  }
  try {
    const [, tree, metrics, shot] = await Promise.all([
      session.send("Accessibility.enable").catch(() => null),
      within(session.send("Accessibility.getFullAXTree"), 4000),
      within(session.send("Page.getLayoutMetrics"), 2000),
      within(session.send("DOMSnapshot.captureSnapshot", { computedStyles: [], includeDOMRects: true }), 5000),
    ]);
    if (!tree?.nodes?.length || !shot?.documents?.length) return null;
    const vv = metrics?.cssVisualViewport || metrics?.visualViewport || {};
    const size = metrics?.cssContentSize || metrics?.contentSize || {};
    const url = page.url();
    const { records, tag, nextId } = buildAxRecords({
      axNodes: tree.nodes,
      domDocs: shot.documents,
      strings: shot.strings || [],
      viewport: { scrollX: vv.pageX || 0, scrollY: vv.pageY || 0, width: vv.clientWidth || 0, height: vv.clientHeight || 0 },
      url,
    });
    // give each control the id the executor acts on; ids already on the page are reused as they are
    if (tag.length) {
      // the DOM agent only knows a document it has been asked for; depth 0 keeps the reply tiny
      await within(session.send("DOM.getDocument", { depth: 0 }), 2000);
      const ids = await within(session.send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: tag.map((t) => t.backendNodeId) }), 3000);
      const nodeIds = ids?.nodeIds || [];
      for (let i = 0; i < nodeIds.length; i += 40) {
        await Promise.all(
          nodeIds.slice(i, i + 40).map((nodeId, k) =>
            nodeId ? session.send("DOM.setAttributeValue", { nodeId, name: "data-vb-id", value: tag[i + k].id }).catch(() => {}) : null,
          ),
        );
      }
    }
    return {
      url,
      title: await page.title().catch(() => ""),
      scrollY: vv.pageY || 0,
      scrollHeight: size.height || 0,
      viewportHeight: vv.clientHeight || 0,
      elements: records,
      perception: "ax",
      nextId,
    };
  } catch {
    return null;
  } finally {
    within(session.detach(), 800).catch(() => {});
  }
}
