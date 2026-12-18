/**
 * Browser MCP - service worker.
 *
 * Responsibilities:
 *   1. Keep a WebSocket open to the local bridge (reconnect with backoff).
 *   2. Maintain the Tab ID registry and push every tab change to the bridge.
 *   3. Execute tool calls coming from the bridge, choosing the best engine.
 *
 * The service worker can be suspended by Chrome at any time, so no state lives
 * only in module variables: the tab refs live in chrome.storage.local (so IDs
 * survive a reload), the tag and connection settings alongside them, and the
 * alarm below wakes us up to re-establish the socket.
 */

import {
  buildTabRecord,
  forgetTab,
  fullId,
  getTag,
  isTabActive,
  listAllTabs,
  listTabs,
  reconcile,
  regenerateTag,
  setTabActive,
  TAB_NOT_ACTIVE_ERROR,
} from "./tabids.js";
import {
  attachedTabIds,
  detachAll,
  detachTab,
  getSession,
  installDebuggerEvents,
} from "./cdp.js";
import { domCall, evalMainWorld } from "./dom.js";

const DEFAULT_PORT = 8765;
const KEEPALIVE_ALARM = "bmcp-keepalive";
const RECONNECT_BASE_MS = 600;
const RECONNECT_MAX_MS = 15000;

let socket = null;
let reconnectDelay = RECONNECT_BASE_MS;
let reconnectTimer = null;
let connecting = false;
let lastError = null;
let connectedAt = null;

installDebuggerEvents();

/* --------------------------------------------------------------- settings */

async function getSettings() {
  const s = await chrome.storage.local.get(["port", "token", "autoAttach", "engine", "label"]);
  return {
    port: Number(s.port || DEFAULT_PORT),
    token: s.token || "",
    autoAttach: s.autoAttach !== false,
    engine: s.engine || "auto", // auto | cdp | dom
    label: s.label || "",
  };
}

export async function saveSettings(patch) {
  await chrome.storage.local.set(patch);
  // Force a reconnect so a new port/token takes effect immediately.
  await disconnect();
  await connect();
  return getSettings();
}

/* ---------------------------------------------------------------- socket */

function status() {
  return {
    connected: !!socket && socket.readyState === WebSocket.OPEN,
    state: socket ? ["connecting", "open", "closing", "closed"][socket.readyState] : "idle",
    port: socketUrl?.port || null,
    connectedAt,
    lastError,
    reconnectDelay,
    browsers: 1,
  };
}

let socketUrl = null;

async function connect() {
  if (connecting) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

  connecting = true;
  try {
    const { port, token } = await getSettings();
    if (!token) {
      lastError = "No token. Open the extension popup and paste the token from the bridge.";
      connecting = false;
      return;
    }

    const tag = await getTag();
    socketUrl = new URL(`ws://127.0.0.1:${port}/ws`);
    socketUrl.searchParams.set("token", token);

    const ws = new WebSocket(socketUrl.toString());
    socket = ws;

    ws.onopen = async () => {
      connecting = false;
      reconnectDelay = RECONNECT_BASE_MS;
      lastError = null;
      connectedAt = Date.now();

      const tabs = await listTabs(); // only AI-active tabs
      const settings = await getSettings();
      const windows = await chrome.windows.getAll({ populate: false });
      const active = tabs.find((t) => t.active);

      ws.send(
        JSON.stringify({
          type: "hello",
          tag,
          label: settings.label || (navigator.userAgent.includes("Edg") ? "Edge" : "Chromium"),
          version: chrome.runtime.getManifest().version,
          tabs,
          windows: windows.map((w) => ({
            id: w.id,
            focused: w.focused,
            state: w.state,
            type: w.type,
            left: w.left,
            top: w.top,
            width: w.width,
            height: w.height,
          })),
          activeTabId: active?.tabId ?? null,
          cdpTabs: attachedTabIds(),
        }),
      );

      broadcastStatus();
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleBridgeMessage(msg);
    };

    ws.onerror = () => {
      lastError = "WebSocket error - is the bridge running on port " + port + "?";
    };

    ws.onclose = () => {
      connecting = false;
      connectedAt = null;
      socket = null;
      broadcastStatus();
      // A rejected handshake (bad token) will never succeed on retry, so back
      // off hard instead of spinning: a tight reconnect loop floods the worker
      // with errors and burns CPU.
      if (lastError && /invalid token|rejected/i.test(lastError)) {
        reconnectDelay = RECONNECT_MAX_MS;
      }
      scheduleReconnect();
    };
  } catch (err) {
    connecting = false;
    lastError = String(err?.message || err);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 1.7, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

async function disconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    const ws = socket;
    socket = null;
    try {
      ws.close(1000, "client disconnect");
    } catch {
      /* ignore */
    }
  }
  connectedAt = null;
}

function send(msg) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

/* ------------------------------------------------------ bridge -> extension */

async function handleBridgeMessage(msg) {
  switch (msg.type) {
    case "welcome":
      await pushTabs();
      break;

    case "call":
      await executeCall(msg);
      break;

    case "reject":
      lastError = `Bridge rejected the connection: ${msg.error}. Check the token.`;
      broadcastStatus();
      break;

    case "ping":
      send({ type: "pong" });
      break;

    default:
      break;
  }
}

async function executeCall(msg) {
  const { requestId, tool, tabId, args = {} } = msg;
  try {
    const result = await dispatch(tool, tabId, args);

    // The DOM agent reports failures as { ok: false, error }. Turn those into
    // real errors so the model sees a failure instead of a success payload.
    if (result && typeof result === "object" && result.ok === false && result.error) {
      send({ type: "error", requestId, error: result.error });
      return;
    }

    send({ type: "result", requestId, result });
  } catch (err) {
    send({
      type: "error",
      requestId,
      error: String(err?.message || err),
      ...(err?.code ? { code: err.code } : {}),
    });
  }
}

/* ---------------------------------------------------------------- engines */

/**
 * Decide whether to use CDP for this tab.
 * "auto" uses CDP unless the tab cannot host it or the user disabled it.
 */
async function shouldUseCdp(tabId, force = null) {
  const { engine } = await getSettings();
  if (force === true) return true;
  if (force === false) return false;
  if (engine === "dom") return false;
  if (engine === "cdp") return true;

  // auto: never try to debug browser-internal pages.
  try {
    const tab = await chrome.tabs.get(tabId);
    if (/^(chrome|edge|about|devtools|chrome-extension|chrome-untrusted):/i.test(tab.url || "")) return false;
    return true;
  } catch {
    return false;
  }
}

/** Run a DOM op, choosing the world based on what the op needs. */
async function dom(tabId, op, args = {}, opts = {}) {
  return domCall(tabId, op, args, opts);
}

/* -------------------------------------------------------------- dispatcher */

async function dispatch(tool, tabId, args) {
  // Hard gate: any call aimed at a concrete tab is refused unless the user
  // has switched that tab on ("This tab is active"). Browser-level commands
  // arrive with tabId -1 and are not tab-scoped.
  if (tabId != null && tabId >= 0 && !(await isTabActive(tabId))) {
    const err = new Error(TAB_NOT_ACTIVE_ERROR);
    err.code = "TAB_NOT_ACTIVE";
    throw err;
  }

  switch (tool) {
    /* ---------------------------------------------------------- observation */

    case "snapshot":
      return dom(tabId, "snapshot", args, { frame: args.frame });

    case "get_text":
      return dom(tabId, "getText", args);

    case "get_html":
      return dom(tabId, "getHtml", args);

    case "query":
      return dom(tabId, "query", args);

    case "find":
      return dom(tabId, "find", args);

    case "page_info":
      return dom(tabId, "pageInfo", {});

    case "frames":
      return dom(tabId, "frames", {});

    case "highlight":
      return dom(tabId, "highlight", { ...args, target: pickTarget(args) });

    case "wait_for": {
      if (args.state === "networkidle") {
        return waitForNetworkIdle(tabId, args);
      }
      return dom(tabId, "waitForDom", args);
    }

    case "screenshot": {
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          const shot = await session.screenshot(args);
          return {
            __screenshot: true,
            data: shot.data,
            mimeType: shot.mimeType,
            summary: `Screenshot of tab ${await safeFullId(tabId)}${args.fullPage ? " (full page)" : ""}`,
            engine: "cdp",
          };
        } catch (err) {
          lastError = `CDP screenshot failed: ${err.message}`;
        }
      }
      const shot = await captureVisibleTab(tabId, args);
      return shot;
    }

    case "eval": {
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          const out = await session.evaluate(args);
          return { ok: true, ...out, engine: "cdp" };
        } catch (err) {
          // Fall through to the scripting engine.
          lastError = `CDP eval failed: ${err.message}`;
        }
      }
      const value = await evalMainWorld(tabId, args.expression, { timeoutMs: args.timeoutMs });
      return { ok: true, value, engine: "scripting" };
    }

    case "console": {
      const session = getSession(tabId);
      if (!(await shouldUseCdp(tabId))) {
        return { ok: false, error: "Console capture needs the CDP engine. Enable it in the extension options." };
      }
      await session.attach();
      return session.console(args);
    }

    case "network": {
      const session = getSession(tabId);
      if (!(await shouldUseCdp(tabId))) {
        return { ok: false, error: "Network capture needs the CDP engine. Enable it in the extension options." };
      }
      await session.attach();
      return session.network(args);
    }

    /* --------------------------------------------------------- interaction */

    case "click": {
      const target = pickTarget(args);
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          return await session.click({ ...args, target });
        } catch (err) {
          lastError = `CDP click failed: ${err.message}`;
        }
      }
      return dom(tabId, "clickDom", { ...args, target }, { frame: args.frame });
    }

    case "type": {
      const target = pickTarget(args);
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          return await session.type({ ...args, target });
        } catch (err) {
          lastError = `CDP type failed: ${err.message}`;
        }
      }
      return dom(tabId, "typeDom", { ...args, target }, { frame: args.frame });
    }

    case "press_key": {
      const target = pickTarget(args);
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          if (target && Object.keys(target).length) {
            await session.click({ target, scrollIntoView: false, force: true }).catch(() => {});
          }
          return await session.pressKey(args);
        } catch (err) {
          lastError = `CDP key press failed: ${err.message}`;
        }
      }
      return dom(tabId, "pressKeyDom", args, { frame: args.frame });
    }

    case "hover": {
      const target = pickTarget(args);
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          return await session.hover({ ...args, target });
        } catch (err) {
          lastError = `CDP hover failed: ${err.message}`;
        }
      }
      return dom(tabId, "hoverDom", { ...args, target }, { frame: args.frame });
    }

    case "scroll": {
      const target = args.ref || args.selector || args.text ? pickTarget(args) : null;
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          return await session.scroll({ ...args, target });
        } catch (err) {
          lastError = `CDP scroll failed: ${err.message}`;
        }
      }
      return dom(tabId, "scrollDom", { ...args, target }, { frame: args.frame });
    }

    case "select_option":
      return dom(tabId, "selectOptionDom", { ...args, target: pickTarget(args) }, { frame: args.frame });

    case "set_checked":
      return dom(tabId, "setCheckedDom", { ...args, target: pickTarget(args) }, { frame: args.frame });

    case "drag":
      return dragAndDrop(tabId, args);

    case "upload_file": {
      const useCdp = await shouldUseCdp(tabId);
      if (!useCdp) {
        return { ok: false, error: "File upload requires the CDP engine." };
      }
      const session = getSession(tabId);
      return session.uploadFile({ ...args, target: pickTarget(args) });
    }

    case "dialog": {
      const useCdp = await shouldUseCdp(tabId);
      if (!useCdp) return { ok: false, error: "Dialog handling requires the CDP engine." };
      const session = getSession(tabId);
      return session.dialog(args);
    }

    case "clipboard": {
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        const session = getSession(tabId);
        try {
          return await session.clipboard(args);
        } catch (err) {
          lastError = `CDP clipboard failed: ${err.message}`;
        }
      }
      if (args.action === "read") {
        const text = await readClipboardInPage(tabId);
        return { text };
      }
      return { ok: false, error: `Clipboard action "${args.action}" needs the CDP engine.` };
    }

    /* ------------------------------------------------------------- tabs */

    case "new_tab": {
      const tab = await chrome.tabs.create({
        url: args.url || "about:blank",
        active: args.active !== false,
        ...(args.windowId ? { windowId: args.windowId } : {}),
      });
      // A tab the AI opens is active for AI by default so it gets a code and
      // stays usable. The user can switch it off in the popup at any time.
      await setTabActive(tab.id, true);
      const record = await buildTabRecord(tab);
      notifyTabCreated(record);
      if (args.url) await waitForTabLoad(tab.id, 30000).catch(() => {});
      return { id: `${await getTag()}-${record.ref}`, tabId: tab.id, url: tab.url || args.url || "about:blank" };
    }

    case "close_tab": {
      const id = await safeFullId(tabId);
      await chrome.tabs.remove(tabId);
      await forgetTab(tabId);
      return { closed: id };
    }

    case "activate_tab": {
      const tab = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      await pushActiveTab();
      return { active: await safeFullId(tabId), url: tab.url, title: tab.title };
    }

    case "move_tab": {
      const props = {};
      if (args.windowId != null) props.windowId = args.windowId;
      if (args.index != null) props.index = args.index;
      if (args.pinned != null) props.pinned = args.pinned;
      const tab = await chrome.tabs.update(tabId, props);
      if (args.muted != null) await chrome.tabs.update(tabId, { muted: args.muted });
      return { moved: await safeFullId(tabId), windowId: tab.windowId, index: tab.index, pinned: tab.pinned };
    }

    case "duplicate_tab": {
      const tab = await chrome.tabs.duplicate(tabId);
      await setTabActive(tab.id, true);
      const record = await buildTabRecord(tab);
      notifyTabCreated(record);
      return { id: `${await getTag()}-${record.ref}`, tabId: tab.id, url: tab.url };
    }

    /* -------------------------------------------------------- navigation */

    case "navigate": {
      const useCdp = await shouldUseCdp(tabId);
      let result;
      if (useCdp) {
        try {
          const session = getSession(tabId);
          result = await session.navigate(args.url, { wait: args.wait !== false, timeoutMs: args.timeoutMs });
        } catch (err) {
          lastError = `CDP navigate failed: ${err.message}`;
        }
      }
      if (!result) {
        await chrome.tabs.update(tabId, { url: args.url });
        if (args.wait !== false) await waitForTabLoad(tabId, args.timeoutMs || 30000);
        const tab = await chrome.tabs.get(tabId);
        result = { navigated: true, url: tab.url, title: tab.title, loaded: true, engine: "tabs-api" };
      }
      return { ...result, tab: await safeFullId(tabId) };
    }

    case "back":
      await chrome.tabs.goBack(tabId).catch(() => {
        throw new Error("No earlier page in this tab's history.");
      });
      return { navigated: "back", tab: await safeFullId(tabId) };

    case "forward":
      await chrome.tabs.goForward(tabId).catch(() => {
        throw new Error("No later page in this tab's history.");
      });
      return { navigated: "forward", tab: await safeFullId(tabId) };

    case "reload": {
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        try {
          const session = getSession(tabId);
          await session.reload(args);
          return { reloaded: true, byPassCache: !!args.byPassCache };
        } catch (err) {
          lastError = `CDP reload failed: ${err.message}`;
        }
      }
      await chrome.tabs.reload(tabId, { bypassCache: !!args.byPassCache });
      return { reloaded: true, byPassCache: !!args.byPassCache };
    }

    case "stop": {
      const useCdp = await shouldUseCdp(tabId);
      if (useCdp) {
        const session = getSession(tabId);
        await session.send("Page.stopLoading").catch(() => {});
        return { stopped: true, engine: "cdp" };
      }
      return { ok: false, error: "Stopping a load requires the CDP engine." };
    }

    case "zoom":
      await chrome.tabs.setZoom(tabId, args.factor);
      return { zoom: args.factor };

    case "pdf": {
      const session = getSession(tabId);
      const out = await session.pdf(args);
      const filename = args.path
        ? args.path
        : `page-${Date.now()}.pdf`;

      // A data: URL download is the only way to write a file from a service worker.
      const url = `data:application/pdf;base64,${out.data}`;
      const downloadId = await chrome.downloads.download({ url, filename, saveAs: false });
      return { downloadId, savedAs: filename, bytes: Math.round((out.data.length * 3) / 4) };
    }

    /* ------------------------------------------------------------ windows */

    case "window": {
      switch (args.action) {
        case "list":
        case undefined: {
          const wins = await chrome.windows.getAll({ populate: true });
          return {
            windows: wins.map((w) => ({
              id: w.id,
              focused: w.focused,
              state: w.state,
              type: w.type,
              bounds: { left: w.left, top: w.top, width: w.width, height: w.height },
              tabs: w.tabs.length,
            })),
          };
        }
        case "new": {
          const win = await chrome.windows.create({
            url: args.url || "about:blank",
            incognito: !!args.incognito,
            focused: true,
          });
          return { created: win.id, tabs: win.tabs?.length };
        }
        case "close":
          await chrome.windows.remove(args.windowId || (await chrome.windows.getCurrent()).id);
          return { closed: true };
        case "minimize":
          await chrome.windows.update(args.windowId, { state: "minimized" });
          return { minimized: true };
        case "maximize":
          await chrome.windows.update(args.windowId, { state: "maximized" });
          return { maximized: true };
        case "restore":
          await chrome.windows.update(args.windowId, { state: "normal" });
          return { restored: true };
        case "fullscreen":
          await chrome.windows.update(args.windowId, { state: "fullscreen" });
          return { fullscreen: true };
        case "focus":
          await chrome.windows.update(args.windowId, { focused: true });
          return { focused: true };
        default:
          throw new Error(`Unknown window action "${args.action}"`);
      }
    }

    /* ---------------------------------------------------------- downloads */

    case "downloads": {
      if (args.action === "wait") {
        return waitForDownload(args.timeoutMs || 30000);
      }
      const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 25 });
      return {
        downloads: items.map((d) => ({
          id: d.id,
          filename: d.filename,
          url: d.url,
          state: d.state,
          bytes: d.bytesReceived,
          total: d.totalBytes,
          startedAt: d.startTime,
        })),
      };
    }

    /* ----------------------------------------------------------- cookies */

    case "cookies": {
      const tab = await chrome.tabs.get(tabId);
      let host = "";
      try {
        host = new URL(tab.url).hostname;
      } catch {
        throw new Error(`This tab has no web origin (${tab.url || "blank"}), so it has no cookies.`);
      }

      if (args.action === "get") {
        const list = await chrome.cookies.getAll({ domain: args.domain || host });
        return {
          count: list.length,
          cookies: list.map((c) => ({
            name: c.name,
            value: c.value.length > 300 ? `${c.value.slice(0, 300)}...` : c.value,
            domain: c.domain,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            sameSite: c.sameSite,
            session: c.session,
            expirationDate: c.expirationDate,
          })),
        };
      }

      if (args.action === "set") {
        const url = `https://${args.domain || host}${args.path || "/"}`;
        const cookie = await chrome.cookies.set({
          url,
          name: args.name,
          value: args.value,
          path: args.path || "/",
          secure: !!args.secure,
          httpOnly: !!args.httpOnly,
          sameSite: args.sameSite,
          ...(args.expirationDate ? { expirationDate: args.expirationDate } : {}),
        });
        return { set: cookie?.name, domain: cookie?.domain };
      }

      if (args.action === "delete") {
        const url = `https://${args.domain || host}${args.path || "/"}`;
        await chrome.cookies.remove({ url, name: args.name });
        return { deleted: args.name };
      }

      if (args.action === "clear") {
        const list = await chrome.cookies.getAll({ domain: args.domain || host });
        for (const c of list) {
          const scheme = c.secure ? "https" : "http";
          await chrome.cookies
            .remove({ url: `${scheme}://${c.domain.replace(/^\./, "")}${c.path}`, name: c.name })
            .catch(() => {});
        }
        return { cleared: list.length };
      }

      throw new Error(`Unknown cookies action "${args.action}"`);
    }

    /* ----------------------------------------------------------- storage */

    case "storage": {
      if (args.area === "indexeddb") {
        const value = await evalMainWorld(
          tabId,
          `(async () => {
             const dbs = await indexedDB.databases();
             const out = {};
             for (const info of dbs) {
               out[info.name] = { version: info.version };
             }
             return out;
           })()`,
        );
        return { ok: true, area: "indexeddb", databases: value };
      }
      return dom(tabId, "storage", args);
    }

    /* ---------------------------------------------------------- emulation */

    case "emulate": {
      const session = getSession(tabId);
      return session.emulate(args);
    }

    case "set_headers": {
      const session = getSession(tabId);
      return session.setHeaders(args);
    }

    case "attach": {
      if (args.attached === false) {
        await detachTab(tabId);
        notifyCdp(tabId, false);
        return { attached: false };
      }
      const session = getSession(tabId);
      await session.attach();
      notifyCdp(tabId, true);
      return { attached: true, owned: session.owned !== false };
    }

    /* -------------------------------------------------------- permissions */

    case "permissions": {
      const tab = await chrome.tabs.get(tabId);
      let origin;
      try {
        origin = new URL(tab.url).origin;
      } catch {
        throw new Error("This tab has no web origin.");
      }
      const perms = args.permissions || [];

      if (args.action === "get") {
        const has = await chrome.permissions.getAll();
        return { origin, granted: has.origins || [], permissions: has.permissions || [] };
      }
      if (args.action === "grant") {
        const ok = await chrome.permissions.request({ permissions: perms }).catch(() => false);
        return { origin, granted: ok, permissions: perms };
      }
      await chrome.permissions.remove({ permissions: perms }).catch(() => {});
      return { origin, reset: perms };
    }

    /* ---------------------------------------------------------- history */

    case "history": {
      if (args.action === "search" || args.action === "recent") {
        const items = await chrome.history.search({
          text: args.query || "",
          maxResults: args.limit || 25,
          startTime: args.startTime || 0,
          endTime: args.endTime || Date.now(),
        });
        return {
          count: items.length,
          entries: items.map((h) => ({
            url: h.url,
            title: h.title,
            visits: h.visitCount,
            lastVisit: h.lastVisitTime,
          })),
        };
      }
      if (args.action === "clear") {
        await chrome.history.deleteAll();
        return { cleared: true };
      }
      throw new Error(`Unknown history action "${args.action}"`);
    }

    /* --------------------------------------------------------- bookmarks */

    case "bookmarks": {
      if (args.action === "tree") {
        const tree = await chrome.bookmarks.getTree();
        const flat = [];
        const walk = (nodes, depth = 0) => {
          for (const n of nodes) {
            if (n.url) flat.push({ id: n.id, title: n.title, url: n.url, depth });
            if (n.children) walk(n.children, depth + 1);
          }
        };
        walk(tree);
        return { count: flat.length, bookmarks: flat.slice(0, 500) };
      }
      if (args.action === "search") {
        const res = await chrome.bookmarks.search(args.query || "");
        return { count: res.length, bookmarks: res.slice(0, 200).map((b) => ({ id: b.id, title: b.title, url: b.url })) };
      }
      if (args.action === "add") {
        const node = await chrome.bookmarks.create({
          title: args.title || args.url,
          url: args.url,
          ...(args.parentId ? { parentId: args.parentId } : {}),
        });
        return { created: node.id, title: node.title, url: node.url };
      }
      throw new Error(`Unknown bookmarks action "${args.action}"`);
    }

    default:
      throw new Error(`The extension does not implement "${tool}".`);
  }
}

/* ------------------------------------------------------------------ helpers */

function pickTarget(args = {}) {
  const target = {};
  if (args.ref) target.ref = args.ref;
  if (args.selector) target.selector = args.selector;
  if (args.text) target.text = args.text;
  if (args.xpath) target.xpath = args.xpath;
  if (args.index != null) target.index = args.index;
  return target;
}

async function safeFullId(tabId) {
  try {
    return await fullId(tabId);
  } catch {
    return `tab:${tabId}`;
  }
}

async function waitForTabLoad(tabId, timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("Tab closed while loading.");
    if (tab.status === "complete") return tab;
    if (Date.now() - started > timeoutMs) {
      return tab; // report what we have rather than throwing on slow pages
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function waitForNetworkIdle(tabId, { timeoutMs = 20000 } = {}) {
  const session = getSession(tabId);
  await session.attach();
  const started = Date.now();
  for (;;) {
    const recent = session.networkBuffer.filter((e) => e.durationMs === null);
    const lastEnd = session.networkBuffer.length
      ? Math.max(...session.networkBuffer.map((e) => e.startTime || 0))
      : 0;
    void lastEnd;
    if (recent.length === 0) return { ok: true, idle: true, waitedMs: Date.now() - started };
    if (Date.now() - started > timeoutMs) {
      return { ok: false, error: `Network still busy after ${timeoutMs}ms`, pending: recent.length };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function captureVisibleTab(tabId, args = {}) {
  const tab = await chrome.tabs.get(tabId);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: args.format === "jpeg" ? "jpeg" : "png",
    ...(args.quality != null ? { quality: args.quality } : {}),
  });
  const data = dataUrl.split(",")[1];
  return {
    __screenshot: true,
    data,
    mimeType: args.format === "jpeg" ? "image/jpeg" : "image/png",
    summary: `Screenshot of tab ${await safeFullId(tabId)} (visible area only - enable CDP for full page)`,
    engine: "captureVisibleTab",
  };
}

async function readClipboardInPage(tabId) {
  return evalMainWorld(tabId, "navigator.clipboard.readText()");
}

async function dragAndDrop(tabId, args) {
  const useCdp = await shouldUseCdp(tabId);
  if (!useCdp) return { ok: false, error: "Drag and drop requires the CDP engine." };

  const session = getSession(tabId);
  const from = await domCall(tabId, "scrollTo", pickTarget(args), { mainWorld: false });
  if (!from?.ok) throw new Error(from?.error || "could not resolve the drag source");

  let toPoint;
  if (args.toRef || args.toSelector) {
    const to = await domCall(tabId, "resolve", { ref: args.toRef, selector: args.toSelector }, { mainWorld: false });
    if (!to?.ok) throw new Error(to?.error || "could not resolve the drop target");
    toPoint = to.center;
  } else if (args.toX != null && args.toY != null) {
    toPoint = { x: args.toX, y: args.toY };
  } else {
    throw new Error("Provide toRef, toSelector or toX/toY.");
  }

  const steps = args.steps || 12;
  const start = from.center;

  await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: start.x,
    y: start.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: start.x + (toPoint.x - start.x) * t,
      y: start.y + (toPoint.y - start.y) * t,
      button: "left",
      buttons: 1,
    });
    await new Promise((r) => setTimeout(r, 16));
  }

  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: toPoint.x,
    y: toPoint.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });

  return { dragged: from.describe, to: toPoint, steps };
}

function waitForDownload(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      resolve(result);
    };

    const onChanged = (delta) => {
      if (delta.state?.current === "complete") {
        chrome.downloads.search({ id: delta.id }).then(([item]) => {
          finish({ completed: true, filename: item?.filename, bytes: item?.fileSize || item?.bytesReceived });
        });
      } else if (delta.state?.current === "interrupted") {
        finish({ completed: false, error: "Download interrupted" });
      }
    };

    const timer = setTimeout(() => finish({ completed: false, error: `No download finished within ${timeoutMs}ms` }), timeoutMs);
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

/* ------------------------------------------------------------ tab events */

async function pushTabs() {
  const tabs = await listTabs(); // only AI-active tabs are ever sent to the bridge
  const windows = await chrome.windows.getAll({ populate: false });
  const active = tabs.find((t) => t.active);

  send({
    type: "tabs",
    tabs,
    windows: windows.map((w) => ({
      id: w.id,
      focused: w.focused,
      state: w.state,
      type: w.type,
      left: w.left,
      top: w.top,
      width: w.width,
      height: w.height,
    })),
    activeTabId: active?.tabId ?? null,
    focusedWindowId: windows.find((w) => w.focused)?.id ?? null,
  });
}

async function pushActiveTab() {
  // Query the active tab across ALL windows. Using lastFocusedWindow here is
  // unreliable right after chrome.windows.update({focused:true}), which is
  // exactly what browser_activate_tab does, so the wrong tab could be reported
  // as active. Prefer the focused window, then any active tab.
  const [focusedWin, allActive] = await Promise.all([
    chrome.windows.getLastFocused({ populate: true }).catch(() => null),
    chrome.tabs.query({ active: true }),
  ]);

  let active = null;
  if (focusedWin?.tabs) {
    active = focusedWin.tabs.find((t) => t.active) || null;
  }
  if (!active) active = allActive[0] || null;

  // The focused tab only counts as the bridge's active tab when it is
  // AI-active; otherwise omitted-tab calls would target a blocked tab.
  const shared = active ? await isTabActive(active.id) : false;
  send({
    type: "active-tab",
    tabId: shared ? active.id : null,
    windowId: active?.windowId ?? focusedWin?.id ?? null,
  });
}

function notifyTabCreated(record) {
  if (!record?.shared || !record?.ref) return;
  send({ type: "tab-created", tab: record });
}

async function notifyTabUpdated(tabId) {
  try {
    if (!(await isTabActive(tabId))) return;
    const tab = await chrome.tabs.get(tabId);
    const record = await buildTabRecord(tab);
    if (!record.shared || !record.ref) return;
    send({ type: "tab-updated", tab: record });
  } catch {
    /* tab vanished */
  }
}

function notifyCdp(tabId, attached) {
  send({ type: "cdp", tabId, attached });
}

chrome.tabs.onCreated.addListener(async (tab) => {
  try {
    // New tabs start switched off (no code), so nothing is sent to the bridge
    // until the user switches them on - or the AI creates one itself.
    if (!(await isTabActive(tab.id))) return;
    const record = await buildTabRecord(tab);
    notifyTabCreated(record);
  } catch {
    /* ignore */
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const wasActive = await isTabActive(tabId).catch(() => false);
  await forgetTab(tabId);
  await detachTab(tabId).catch(() => {});
  if (wasActive) send({ type: "tab-removed", tabId });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && !changeInfo.status && changeInfo.audible === undefined) return;
  await notifyTabUpdated(tabId);
  if (changeInfo.url) await pushActiveTab();
});

chrome.tabs.onActivated.addListener(async () => {
  await pushActiveTab();
});

chrome.tabs.onMoved.addListener(() => pushTabs());
chrome.tabs.onAttached.addListener(() => pushTabs());
chrome.tabs.onDetached.addListener(() => pushTabs());
chrome.windows.onFocusChanged.addListener(() => pushActiveTab());

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.__bmcpPopup === true) {
      switch (msg.op) {
        case "status": {
          const settings = await getSettings();
          const tag = await getTag();
          sendResponse({ ...status(), tag, settings, tabs: await listAllTabs() });
          return;
        }
        case "tabs":
          sendResponse({ tabs: await listAllTabs(), tag: await getTag() });
          return;
        case "toggleActive": {
          const tabId = Number(msg.tabId);
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (!tab) {
            sendResponse({ ok: false, error: "Tab no longer exists." });
            return;
          }
          const active = !!msg.active;
          await setTabActive(tabId, active);
          if (!active) {
            await detachTab(tabId).catch(() => {});
            notifyCdp(tabId, false);
          }
          // Re-publish: switching on adds the tab (with a new code) to the
          // bridge; switching off removes it so MCP can no longer reach it.
          await pushTabs();
          await pushActiveTab();
          sendResponse({ ok: true, tabId, active, tabs: await listAllTabs(), tag: await getTag() });
          return;
        }
        case "save":
          sendResponse(await saveSettings(msg.patch));
          return;
        case "connect":
          await connect();
          sendResponse({ ok: true });
          return;
        case "disconnect":
          await disconnect();
          sendResponse({ ok: true });
          return;
        case "regenerateTag": {
          const tag = await regenerateTag();
          await disconnect();
          await connect();
          sendResponse({ tag });
          return;
        }
        case "copyId": {
          const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          sendResponse({ id: active ? await fullId(active.id) : null });
          return;
        }
        default:
          sendResponse({ ok: false, error: `unknown popup op ${msg.op}` });
      }
      return;
    }
    sendResponse({ ok: false, error: "unhandled" });
  })();
  return true;
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "copy-tab-id") {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active) {
      const id = await fullId(active.id);
      if (!id) return; // tab is not AI-active, so it has no code to copy
      await chrome.scripting
        .executeScript({
          target: { tabId: active.id },
          func: (text) => navigator.clipboard.writeText(text).catch(() => {}),
          args: [id],
          world: "MAIN",
        })
        .catch(() => {});
    }
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!socket || socket.readyState !== WebSocket.OPEN) connect();
    else send({ type: "ping" });
  }
});

function broadcastStatus() {
  chrome.runtime.sendMessage({ __bmcpBroadcast: "status", status: status() }).catch(() => {});
}

/* ---------------------------------------------------------------- startup */

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());

// Reconcile first: this drops refs for closed tabs and mints refs for tabs that
// appeared while the worker was suspended, so IDs are stable before we connect.
reconcile()
  .catch(() => {})
  .finally(() => connect());

// The service worker wakes on this event after being suspended.
self.addEventListener?.("activate", () => connect());
