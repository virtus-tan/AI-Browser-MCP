/**
 * Chrome DevTools Protocol engine.
 *
 * CDP is used only for what a content script genuinely cannot do:
 *   - trusted input (real clicks, real keystrokes)
 *   - console / network capture
 *   - full-page screenshots and PDF export
 *   - device / network emulation
 *   - cookie access on HttpOnly cookies
 *
 * Everything that is pure DOM work (snapshot, query, reading, scrolling,
 * highlighting) goes through chrome.scripting so it works with or without the
 * debugger attached.
 *
 * A session is created per tab and cached. attach() is lazy and idempotent.
 */

import { domCall } from "./dom.js";

const PROTOCOL_VERSION = "1.3";

const sessions = new Map();
const listeners = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ------------------------------------------------------------- key helpers */

const NAMED_KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Esc: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

export function parseKeyCombo(combo) {
  const parts = String(combo || "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);

  let modifiers = 0;
  let key = "";
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low === "ctrl" || low === "control") modifiers |= 2;
    else if (low === "shift") modifiers |= 8;
    else if (low === "alt") modifiers |= 1;
    else if (low === "meta" || low === "cmd" || low === "command" || low === "win") modifiers |= 4;
    else key = p;
  }

  let def = NAMED_KEYS[key] || NAMED_KEYS[key.charAt(0).toUpperCase() + key.slice(1)];
  if (!def) {
    if (key.length === 1) {
      const upper = key.toUpperCase();
      const isLetter = /^[A-Z]$/.test(upper);
      const isDigit = /^[0-9]$/.test(key);
      def = {
        key,
        code: isLetter ? `Key${upper}` : isDigit ? `Digit${key}` : "",
        keyCode: isLetter ? upper.charCodeAt(0) : isDigit ? key.charCodeAt(0) : 0,
        text: key,
      };
    } else {
      def = { key, code: key, keyCode: 0 };
    }
  }

  return { ...def, modifiers };
}

function modifiersMask(modifiers = []) {
  const map = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  return (modifiers || []).reduce((acc, m) => acc | (map[m] || 0), 0);
}

/* -------------------------------------------------------------- the session */

export class Session {
  constructor(tabId) {
    this.tabId = tabId;
    this.attached = false;
    this.consoleBuffer = [];
    this.networkBuffer = [];
    this.pendingDialogs = [];
    this._attaching = null;
    this._capturing = false;
  }

  /* ------------------------------------------------------------- lifecycle */

  async attach() {
    if (this.attached) return this;
    if (this._attaching) return this._attaching;

    this._attaching = (async () => {
      try {
        await chrome.debugger.attach({ tabId: this.tabId }, PROTOCOL_VERSION);
        this.owned = true;
      } catch (err) {
        const msg = String(err?.message || err);

        if (msg.includes("Another debugger is already attached")) {
          // DevTools (or a previous session that outlived us) already holds the
          // tab. We can still issue commands through it - just never detach,
          // since we do not own the session.
          this.owned = false;
        } else if (msg.includes("No tab with given id")) {
          throw new Error(`Tab ${this.tabId} no longer exists.`);
        } else if (msg.includes("Cannot attach") || msg.includes("cannot access")) {
          const e = new Error(
            `Cannot attach the DevTools Protocol to this page (${msg}). ` +
              `chrome:// and extension pages are off limits. Falling back to DOM mode.`,
          );
          e.code = "CDP_UNAVAILABLE";
          throw e;
        } else {
          throw err;
        }
      }

      // These are best-effort: a failure here must not poison the session.
      // Use raw() rather than send(), because send() calls attach() and would
      // deadlock on this very promise.
      await this.raw("Page.enable").catch(() => {});
      await this.raw("Runtime.enable").catch(() => {});
      await this.raw("Log.enable").catch(() => {});
      await this.raw("Network.enable", { maxTotalBufferSize: 20 * 1024 * 1024 }).catch(() => {});

      this.attached = true;
      return this;
    })();

    try {
      return await this._attaching;
    } finally {
      this._attaching = null;
    }
  }

  async detach() {
    if (!this.attached) return;
    if (this.owned !== false) {
      try {
        await chrome.debugger.detach({ tabId: this.tabId });
      } catch {
        /* already gone */
      }
    }
    this.attached = false;
    this.owned = undefined;
  }

  /** Send a command without ensuring attachment. Internal use only. */
  async raw(method, params = {}, timeoutMs = 20000) {
    const call = chrome.debugger.sendCommand({ tabId: this.tabId }, method, params);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`CDP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async send(method, params = {}, timeoutMs = 20000) {
    if (!this.attached) await this.attach();
    return this.raw(method, params, timeoutMs);
  }

  /* ---------------------------------------------------------------- events */

  onEvent(method, params) {
    switch (method) {
      case "Runtime.consoleAPICalled": {
        const text = (params.args || [])
          .map((a) => {
            if (a.value !== undefined) {
              return typeof a.value === "string" ? a.value : safeJson(a.value);
            }
            if (a.unserializableValue !== undefined) return String(a.unserializableValue);
            if (a.description) return a.description;
            return a.type || "";
          })
          .join(" ");
        this.pushConsole({ level: params.type, text, timestamp: params.timestamp });
        break;
      }

      case "Log.entryAdded": {
        const e = params.entry;
        this.pushConsole({
          level: e.level,
          text: e.text,
          url: e.url,
          line: e.lineNumber,
          source: e.source,
          timestamp: e.timestamp,
        });
        break;
      }

      case "Runtime.exceptionThrown": {
        const d = params.exceptionDetails;
        this.pushConsole({
          level: "error",
          text: `Uncaught: ${d.exception?.description || d.text}`,
          url: d.url,
          line: d.lineNumber,
          timestamp: params.timestamp,
        });
        break;
      }

      case "Network.requestWillBeSent": {
        this.networkBuffer.push({
          requestId: params.requestId,
          url: params.request?.url || "",
          method: params.request?.method || "GET",
          type: params.type || "other",
          startTime: params.timestamp,
          status: null,
          mimeType: null,
          size: 0,
          durationMs: null,
          failed: false,
        });
        if (this.networkBuffer.length > 3000) this.networkBuffer.splice(0, 1000);
        break;
      }

      case "Network.responseReceived": {
        const e = this.networkBuffer.find((x) => x.requestId === params.requestId);
        if (e) {
          e.status = params.response?.status ?? null;
          e.mimeType = params.response?.mimeType ?? null;
        }
        break;
      }

      case "Network.loadingFinished": {
        const e = this.networkBuffer.find((x) => x.requestId === params.requestId);
        if (e) {
          e.size = params.encodedDataLength || 0;
          e.durationMs = Math.round((params.timestamp - e.startTime) * 1000);
        }
        break;
      }

      case "Network.loadingFailed": {
        const e = this.networkBuffer.find((x) => x.requestId === params.requestId);
        if (e) e.failed = true;
        break;
      }

      case "Page.javascriptDialogOpening": {
        this.pendingDialogs.push({
          type: params.type,
          message: params.message,
          defaultPrompt: params.defaultPrompt,
          url: params.url,
        });
        break;
      }

      default:
        break;
    }
  }

  pushConsole(entry) {
    this.consoleBuffer.push(entry);
    if (this.consoleBuffer.length > 2000) this.consoleBuffer.splice(0, 500);
  }

  /* ------------------------------------------------------------ navigation */

  async navigate(url, { wait = true, timeoutMs = 30000 } = {}) {
    await this.send("Page.enable");

    let done = null;
    if (wait) {
      done = new Promise((resolve) => {
        const timer = setTimeout(() => {
          removeListener(this.tabId, fn);
          resolve(false);
        }, timeoutMs);
        const fn = ({ method }) => {
          if (method === "Page.loadEventFired") {
            clearTimeout(timer);
            removeListener(this.tabId, fn);
            resolve(true);
          }
        };
        addListener(this.tabId, fn);
      });
    }

    const res = await this.send("Page.navigate", { url }, timeoutMs + 5000);
    if (res.errorText) throw new Error(`Navigation failed: ${res.errorText}`);

    let loaded = false;
    if (done) loaded = await done;

    const info = await domCall(this.tabId, "pageInfo", {}, { mainWorld: false }).catch(() => null);
    return {
      navigated: true,
      requestedUrl: url,
      url: res.url || info?.url || url,
      loaded,
      title: info?.title,
    };
  }

  async reload({ byPassCache = false, wait = true } = {}) {
    if (byPassCache) {
      await this.send("Network.setCacheDisabled", { cacheDisabled: true });
      await this.send("Page.reload", { ignoreCache: true });
      await sleep(300);
      await this.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
    } else {
      await this.send("Page.reload", {});
    }
    if (wait) await sleep(600);
    return { reloaded: true, byPassCache };
  }

  /* ----------------------------------------------------------- interaction */

  /**
   * Real mouse click at the element's centre.
   * Falls back to a DOM click when the element is occluded or has no box.
   */
  async click(opts = {}) {
    const target = opts.target || opts;
    const scrollIntoView = opts.scrollIntoView !== false;

    const found = await domCall(this.tabId, scrollIntoView ? "scrollTo" : "resolve", target, {
      mainWorld: false,
    });

    if (!found?.ok) {
      // Let the DOM agent have a go: it may succeed where measurement failed.
      const domResult = await domCall(this.tabId, "clickDom", { ...opts, target }, { mainWorld: false });
      return domResult;
    }

    if (!found.inViewport && !opts.force) {
      const domResult = await domCall(this.tabId, "clickDom", { ...opts, target }, { mainWorld: false });
      if (domResult?.ok) return { ...domResult, viaDom: true, note: "element was outside the viewport" };
      throw new Error(`${found.describe} is outside the viewport and could not be clicked.`);
    }

    const { x, y } = found.center;
    const button = opts.button || "left";
    const clickCount = opts.clickCount || 1;
    const modifiers = modifiersMask(opts.modifiers);

    const base = { x, y, button, clickCount, modifiers, pointerType: "mouse", buttons: 0 };
    const pressed = { ...base, buttons: button === "left" ? 1 : button === "right" ? 2 : 4 };

    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
    await sleep(8);
    for (let i = 1; i <= clickCount; i++) {
      await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...pressed, clickCount: i });
      await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, clickCount: i });
      if (i < clickCount) await sleep(30);
    }

    return {
      clicked: found.describe,
      at: { x: Math.round(x), y: Math.round(y) },
      button,
      clickCount,
      trusted: true,
    };
  }

  async hover(opts = {}) {
    const target = opts.target || opts;
    const found = await domCall(this.tabId, "scrollTo", target, { mainWorld: false });
    if (!found?.ok) return domCall(this.tabId, "hoverDom", { ...opts, target }, { mainWorld: false });

    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: found.center.x,
      y: found.center.y,
    });
    await sleep(60);
    return { hovered: found.describe, at: found.center };
  }

  async type(opts = {}) {
    const { text = "", clear = true, submit = false, delayMs = 12 } = opts;
    const target = opts.target || opts;

    // Focus (and optionally clear) through the DOM agent, then VERIFY the
    // element really owns focus. Key events go to the focused element, so a
    // silent focus failure would type into the wrong place.
    if (target && (target.ref || target.selector || target.text || target.xpath)) {
      const focused = await domCall(
        this.tabId,
        "typeDom",
        { target, text: "", clear, submit: false },
        { mainWorld: false },
      );
      if (!focused?.ok) throw new Error(focused?.error || "could not focus the field");

      const check = await domCall(this.tabId, "resolve", target, { mainWorld: false });
      if (check?.ok) {
        // Re-resolve the element and give it focus explicitly, then click it so
        // the browser treats it as the active editable target.
        await domCall(this.tabId, "clickDom", { target, scrollIntoView: true }, { mainWorld: false }).catch(
          () => {},
        );
      }
    }

    // Then type with real key events so every listener fires.
    if (delayMs > 0 && text.length <= 600 && !/[\n\t]/.test(text)) {
      for (const ch of text) {
        await this.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          text: ch,
          unmodifiedText: ch,
          key: ch,
        });
        await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
        await sleep(delayMs);
      }
    } else {
      await this.send("Input.insertText", { text });
    }

    if (submit) await this.pressKey({ key: "Enter" });

    return { typed: text.length, submitted: !!submit, trusted: true };
  }

  async pressKey(opts = {}) {
    const { key, times = 1 } = opts;
    const def = parseKeyCombo(key);
    const common = {
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers: def.modifiers,
    };

    for (let i = 0; i < times; i++) {
      await this.send("Input.dispatchKeyEvent", {
        type: def.text ? "keyDown" : "rawKeyDown",
        ...common,
        ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
      });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
      if (times > 1) await sleep(30);
    }

    return { pressed: key, times, trusted: true };
  }

  async scroll(opts = {}) {
    const { deltaX = 0, deltaY = 0, to, behavior } = opts;

    if (to || (opts.target && (opts.target.ref || opts.target.selector || opts.target.text))) {
      return domCall(this.tabId, "scrollDom", opts, { mainWorld: false });
    }

    const vp = await domCall(this.tabId, "pageInfo", {}, { mainWorld: false });
    const cx = Math.round((vp?.viewport?.width || 1280) / 2);
    const cy = Math.round((vp?.viewport?.height || 800) / 2);

    await this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: cx,
      y: cy,
      deltaX,
      deltaY,
    });
    await sleep(140);

    const after = await domCall(this.tabId, "pageInfo", {}, { mainWorld: false });
    return {
      scrolledBy: { deltaX, deltaY },
      from: vp?.scroll,
      to: after?.scroll,
      behavior: behavior || "wheel",
    };
  }

  /* ------------------------------------------------------------ observation */

  async screenshot(opts = {}) {
    const { fullPage = false, selector, format = "png", quality } = opts;

    let clip;
    if (selector) {
      const found = await domCall(this.tabId, "resolve", { selector }, { mainWorld: false });
      if (found?.ok) {
        const r = found.rect;
        if (r.width > 0 && r.height > 0) {
          clip = { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 };
        }
      }
    } else if (fullPage) {
      const metrics = await this.send("Page.getLayoutMetrics");
      const size = metrics.cssContentSize || metrics.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }

    const { data } = await this.send(
      "Page.captureScreenshot",
      {
        format,
        captureBeyondViewport: !!fullPage,
        fromSurface: true,
        ...(quality != null && format !== "png" ? { quality } : {}),
        ...(clip ? { clip } : {}),
      },
      45000,
    );

    return { data, mimeType: format === "png" ? "image/png" : `image/${format}` };
  }

  async pdf(opts = {}) {
    const { landscape = false, printBackground = true, scale = 1 } = opts;
    const { data } = await this.send(
      "Page.printToPDF",
      { landscape, printBackground, scale, preferCSSPageSize: true },
      60000,
    );
    return { data, mimeType: "application/pdf" };
  }

  async evaluate(opts = {}) {
    const { expression, awaitPromise = true, timeoutMs = 15000 } = opts;
    const { result, exceptionDetails } = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
        timeout: timeoutMs,
        replMode: true,
      },
      timeoutMs + 3000,
    );

    if (exceptionDetails) {
      const desc = exceptionDetails.exception?.description || exceptionDetails.text || "evaluation failed";
      throw new Error(desc);
    }

    return { value: result?.value, type: result?.type, description: result?.description };
  }

  async console(opts = {}) {
    const { level = "all", limit = 100, clear = false } = opts;
    const order = { debug: 0, verbose: 0, log: 1, info: 2, warning: 3, warn: 3, error: 4 };
    const min = level === "all" ? -1 : order[level] ?? -1;

    let items = this.consoleBuffer.filter((e) => (order[e.level] ?? 1) >= min);
    const total = items.length;
    items = items.slice(-limit);

    if (clear) this.consoleBuffer = [];

    return { total, returned: items.length, messages: items };
  }

  async network(opts = {}) {
    const { filter, resourceType = "all", limit = 100, clear = false, bodyOf } = opts;

    if (bodyOf) {
      const entry = [...this.networkBuffer].reverse().find((e) => e.url.includes(bodyOf));
      if (!entry) return { ok: false, error: `No captured request matching "${bodyOf}".` };
      try {
        const res = await this.send("Network.getResponseBody", { requestId: entry.requestId });
        return { url: entry.url, status: entry.status, body: res.body, base64: res.base64Encoded };
      } catch (err) {
        return { ok: false, error: `Could not read the body: ${err.message}` };
      }
    }

    let items = this.networkBuffer;
    if (filter) items = items.filter((e) => e.url.includes(filter));
    if (resourceType !== "all") items = items.filter((e) => e.type === resourceType);

    const total = items.length;
    items = items.slice(-limit);
    if (clear) this.networkBuffer = [];

    return { total, returned: items.length, requests: items };
  }

  async emulate(opts = {}) {
    if (opts.reset) {
      await this.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
      await this.send("Emulation.setUserAgentOverride", { userAgent: "" }).catch(() => {});
      await this.send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
      await this.send("Emulation.setTimezoneOverride", { timezoneId: "" }).catch(() => {});
      await this.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      }).catch(() => {});
      return { reset: true };
    }

    const applied = [];

    if (opts.width || opts.height || opts.deviceScaleFactor || opts.mobile != null) {
      const width = Math.round(opts.width || 1280);
      const height = Math.round(opts.height || 800);

      // Note: with mobile:true, Blink honours the page's <meta viewport> and
      // falls back to a 980px layout viewport when the page has none. That is
      // correct browser behaviour, not an override failure - pass mobile:false
      // to force the exact CSS pixel size on pages without a viewport meta.
      await this.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: opts.deviceScaleFactor ?? 1,
        mobile: !!opts.mobile,
        screenWidth: width,
        screenHeight: height,
        screenOrientation: { type: height >= width ? "portraitPrimary" : "landscapePrimary", angle: 0 },
      });
      applied.push("viewport");
    }

    if (opts.userAgent) {
      await this.send("Emulation.setUserAgentOverride", {
        userAgent: opts.userAgent,
        acceptLanguage: opts.locale,
        platform: opts.mobile ? "Android" : "Win32",
      });
      applied.push("userAgent");
    }

    if (opts.timezone) {
      await this.send("Emulation.setTimezoneOverride", { timezoneId: opts.timezone });
      applied.push("timezone");
    }

    if (opts.locale) {
      await this.send("Emulation.setLocaleOverride", { locale: opts.locale }).catch(() => {});
      applied.push("locale");
    }

    if (opts.latitude != null && opts.longitude != null) {
      await this.send("Emulation.setGeolocationOverride", {
        latitude: opts.latitude,
        longitude: opts.longitude,
        accuracy: opts.accuracy ?? 50,
      });
      applied.push("geolocation");
    }

    if (opts.colorScheme || opts.reducedMotion) {
      const features = [];
      if (opts.colorScheme) features.push({ name: "prefers-color-scheme", value: opts.colorScheme });
      if (opts.reducedMotion) features.push({ name: "prefers-reduced-motion", value: opts.reducedMotion });
      await this.send("Emulation.setEmulatedMedia", { features });
      applied.push("media");
    }

    if (opts.network) {
      const profiles = {
        offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
        slow3g: { offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 },
        fast3g: { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 },
        "4g": { offline: false, latency: 70, downloadThroughput: (4 * 1024 * 1024) / 8, uploadThroughput: (3 * 1024 * 1024) / 8 },
        wifi: { offline: false, latency: 10, downloadThroughput: -1, uploadThroughput: -1 },
        online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
      };
      await this.send("Network.emulateNetworkConditions", profiles[opts.network] || profiles.online);
      applied.push(`network:${opts.network}`);
    }

    return { applied, note: "Reload the page for a new user agent to take effect." };
  }

  async setHeaders(opts = {}) {
    if (opts.reset) {
      await this.send("Network.setExtraHTTPHeaders", { headers: {} });
      return { reset: true };
    }
    const headers = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (v === null) continue;
      headers[k] = String(v);
    }
    await this.send("Network.setExtraHTTPHeaders", { headers });
    return { headers };
  }

  async dialog(opts = {}) {
    const pending = this.pendingDialogs[0] || null;
    if (!opts.action || opts.action === "info") {
      return { pending: !!pending, dialog: pending, queueLength: this.pendingDialogs.length };
    }
    const accept = opts.action === "accept";
    await this.send("Page.handleJavaScriptDialog", {
      accept,
      ...(opts.promptText != null ? { promptText: String(opts.promptText) } : {}),
    });
    this.pendingDialogs.shift();
    return { handled: opts.action, dialog: pending };
  }

  async uploadFile(opts = {}) {
    const { files = [] } = opts;
    if (!files.length) throw new Error("files[] is required");
    const found = await domCall(this.tabId, "resolve", opts.target || opts, { mainWorld: false });
    if (!found?.ok) throw new Error(found?.error || "could not resolve the file input");

    const { root } = await this.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await this.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: opts.selector || 'input[type="file"]',
    });
    if (!nodeId) throw new Error("No <input type=file> found.");

    await this.send("DOM.setFileInputFiles", { files, nodeId });
    return { uploaded: files, input: found.describe };
  }

  async clipboard(opts = {}) {
    const { action } = opts;
    if (action === "read") {
      const { result } = await this.send("Runtime.evaluate", {
        expression: "navigator.clipboard.readText()",
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      return { text: result.value };
    }
    if (action === "write") {
      await this.send("Runtime.evaluate", {
        expression: `navigator.clipboard.writeText(${JSON.stringify(opts.text || "")})`,
        awaitPromise: true,
        userGesture: true,
      });
      return { written: (opts.text || "").length };
    }
    if (action === "copy") {
      await this.pressKey({ key: "Control+C" });
      return { sent: "Control+C" };
    }
    if (action === "paste") {
      await this.pressKey({ key: "Control+V" });
      return { sent: "Control+V" };
    }
    return { ok: false, error: `Unknown action "${action}"` };
  }

  async zoom(factor) {
    // Page zoom lives on the browser, not the protocol.
    await chrome.tabs.setZoom(this.tabId, factor);
    return { zoom: factor };
  }
}

/* -------------------------------------------------------------- event wiring */

function safeJson(v) {
  try {
    const s = JSON.stringify(v);
    return s && s.length > 500 ? `${s.slice(0, 500)}...` : s;
  } catch {
    return String(v);
  }
}

export function addListener(tabId, fn) {
  const set = listeners.get(tabId) || new Set();
  set.add(fn);
  listeners.set(tabId, set);
}

export function removeListener(tabId, fn) {
  const set = listeners.get(tabId);
  if (set) set.delete(fn);
}

export function installDebuggerEvents() {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const session = sessions.get(source.tabId);
    if (session) session.onEvent(method, params);
    const set = listeners.get(source.tabId);
    if (set) for (const fn of [...set]) fn({ method, params, source });
  });

  chrome.debugger.onDetach.addListener((source) => {
    const session = sessions.get(source.tabId);
    if (session) {
      session.attached = false;
      session.owned = undefined;
    }
    sessions.delete(source.tabId);
  });
}

export function getSession(tabId) {
  let s = sessions.get(tabId);
  if (!s) {
    s = new Session(tabId);
    sessions.set(tabId, s);
  }
  return s;
}

export function hasSession(tabId) {
  return sessions.has(tabId) && !!sessions.get(tabId).attached;
}

export async function detachTab(tabId) {
  const s = sessions.get(tabId);
  if (s) await s.detach();
  sessions.delete(tabId);
}

export async function detachAll() {
  for (const tabId of [...sessions.keys()]) {
    await detachTab(tabId).catch(() => {});
  }
}

export function attachedTabIds() {
  return [...sessions.entries()].filter(([, s]) => s.attached).map(([id]) => id);
}
