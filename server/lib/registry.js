/**
 * Browser + tab registry.
 *
 * Keeps track of every connected browser (one per extension instance) and the
 * tabs it reports. Tab IDs are minted by the extension so they survive service
 * worker restarts; this registry is the authoritative lookup for "which browser
 * and which raw tabId does K7-A1B2 mean right now".
 */

import { EventEmitter } from "node:events";

let connSeq = 0;

export class BrowserConn {
  constructor(ws, info) {
    this.id = `b${++connSeq}`;
    this.ws = ws;
    this.tag = info.tag || "UNK";
    this.label = info.label || "Browser";
    this.version = info.version || "";
    this.startedAt = Date.now();
    this.tabs = new Map(); // tabId -> tab record
    this.activeTabId = null;
    this.focusedWindowId = null;
    this.windows = [];
    this.cdpTabs = new Set();
    this.pending = new Map(); // requestId -> {resolve, reject, timer}
  }

  get tabCount() {
    return this.tabs.size;
  }

  describe() {
    return {
      browser: this.tag,
      id: this.id,
      label: this.label,
      version: this.version,
      tabs: this.tabs.size,
      windows: this.windows.length,
      activeTabId: this.activeTabId ? this.tabRefOf(this.activeTabId) : null,
      connectedForMs: Date.now() - this.startedAt,
    };
  }

  tabRefOf(rawTabId) {
    const t = this.tabs.get(rawTabId);
    return t ? t.ref : null;
  }

  setTabs(list) {
    this.tabs.clear();
    for (const t of list) this.tabs.set(t.tabId, t);
  }

  upsertTab(tab) {
    this.tabs.set(tab.tabId, tab);
    return tab;
  }

  removeTab(tabId) {
    this.tabs.delete(tabId);
    this.cdpTabs.delete(tabId);
    if (this.activeTabId === tabId) this.activeTabId = null;
  }
}

export class Registry extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, BrowserConn>} */
    this.conns = new Map();
  }

  add(ws, info) {
    const conn = new BrowserConn(ws, info);
    this.conns.set(conn.id, conn);
    this.emit("browser-connected", conn);
    return conn;
  }

  remove(conn) {
    this.conns.delete(conn.id);
    for (const { reject, timer } of conn.pending.values()) {
      clearTimeout(timer);
      reject(new Error("browser disconnected"));
    }
    conn.pending.clear();
    this.emit("browser-disconnected", conn);
  }

  byId(id) {
    return this.conns.get(id) || null;
  }

  all() {
    return [...this.conns.values()];
  }

  /**
   * Parse a user/AI supplied tab reference into { conn, tab }.
   *
   * Accepted forms:
   *   "K7-A1B2"  full Tab ID
   *   "A1B2"     tabRef, searched across all browsers (must be unique)
   *   "123456"   raw chrome tabId
   *   undefined  the currently focused tab
   */
  resolveTab(reference) {
    const conns = this.all();
    if (!conns.length) {
      throw new Error(
        "No browser is connected. Open the Browser MCP extension (popup) or check that the bridge is running.",
      );
    }

    if (reference === undefined || reference === null || reference === "") {
      // Only the focused tab counts when it is AI-active (i.e. present in the
      // registry). Never fall back to some other tab: tabs without a code must
      // stay unreachable by the AI.
      for (const c of conns) {
        if (c.activeTabId != null && c.tabs.has(c.activeTabId)) {
          return { conn: c, tab: c.tabs.get(c.activeTabId) };
        }
      }
      const anyTabs = conns.some((c) => c.tabs.size);
      if (anyTabs) {
        const ids = conns
          .flatMap((c) => [...c.tabs.values()].map((t) => `${c.tag}-${t.ref}`))
          .join(", ");
        throw new Error(
          `The focused tab is not active for AI (it has no Tab ID and is blocked). ` +
            `Open the extension popup and switch on "This tab is active" for it, or pass one of the accessible Tab IDs: ${ids}.`,
        );
      }
      throw new Error(
        `No tab is active for AI. Open the extension popup and switch on "This tab is active" for the tab you want the AI to use.`,
      );
    }

    const raw = String(reference).trim();

    // 1. Full "TAG-REF"
    const full = /^([A-Za-z0-9]{2,6})-([A-Za-z0-9]{2,8})$/.exec(raw);
    if (full) {
      const [, tag, ref] = full;
      const conn = conns.find((c) => c.tag.toUpperCase() === tag.toUpperCase());
      if (!conn) {
        throw new Error(
          `Browser "${tag}" is not connected. Connected browsers: ${conns.map((c) => c.tag).join(", ")}`,
        );
      }
      const tab = [...conn.tabs.values()].find((t) => t.ref.toUpperCase() === ref.toUpperCase());
      if (!tab) {
        throw new Error(
          `Tab "${raw}" does not exist. Open tabs on ${tag}: ${[...conn.tabs.values()]
            .map((t) => `${t.ref}`)
            .join(", ")}`,
        );
      }
      return { conn, tab };
    }

    // 2. Bare tabRef
    const matches = [];
    for (const c of conns) {
      for (const t of c.tabs.values()) {
        if (t.ref.toUpperCase() === raw.toUpperCase()) matches.push({ conn: c, tab: t });
      }
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Tab ref "${raw}" is ambiguous across browsers: ${matches
          .map((m) => `${m.conn.tag}-${m.tab.ref}`)
          .join(", ")}. Use the full Tab ID.`,
      );
    }

    // 3. Raw numeric tabId
    if (/^\d+$/.test(raw)) {
      const num = Number(raw);
      const hits = [];
      for (const c of conns) {
        if (c.tabs.has(num)) hits.push({ conn: c, tab: c.tabs.get(num) });
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) {
        throw new Error(
          `Raw tabId ${raw} exists in more than one browser (${hits
            .map((h) => `${h.conn.tag}-${h.tab.ref}`)
            .join(", ")}). Use the full Tab ID from the popup.`,
        );
      }
      throw new Error(`No open tab has raw id ${raw}.`);
    }

    throw new Error(
      `"${raw}" is not a valid Tab ID. Use the ID shown in the extension popup, e.g. K7-A1B2.`,
    );
  }

  listAll() {
    const out = [];
    for (const c of this.all()) {
      for (const t of c.tabs.values()) {
        out.push({
          id: `${c.tag}-${t.ref}`,
          browser: c.tag,
          windowId: t.windowId,
          tabId: t.tabId,
          // The bridge's own activeTabId is authoritative: per-record flags can
          // lag behind when the browser updates them asynchronously.
          active: c.activeTabId != null ? t.tabId === c.activeTabId : !!t.active,
          pinned: !!t.pinned,
          audible: !!t.audible,
          discarded: !!t.discarded,
          status: t.status || "unknown",
          title: t.title || "",
          url: t.url || "",
          cdp: c.cdpTabs.has(t.tabId),
        });
      }
    }
    return out;
  }

  /**
   * Forget a tab immediately, without waiting for the browser to confirm.
   * Used after a close command so the registry never advertises a dead tab.
   */
  forgetTab(conn, tabId) {
    if (!conn) return;
    conn.removeTab(tabId);
  }
}
