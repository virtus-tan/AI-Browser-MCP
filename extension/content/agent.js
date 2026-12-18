/**
 * Browser MCP - DOM agent.
 *
 * This file is the single source of truth for everything that touches the page.
 * It is loaded two ways and behaves identically in both:
 *
 *   1. As a content script (isolated world) - fallback path.
 *   2. Injected into the page's MAIN world via chrome.scripting.executeScript.
 *
 * Because element refs are DERIVED, not stored, both paths agree: ref "e12" is
 * always "the 12th entry in document order of the interesting-element index".
 * That means a ref minted by a snapshot in one engine still resolves in the
 * other, and refs survive page reloads of identical documents.
 *
 * Nothing here depends on browser APIs beyond the DOM, so it is safe to run in
 * either world.
 */

(() => {
  if (globalThis.__bmcp && globalThis.__bmcp.version >= 1) return;

  const MAX_TEXT = 400;

  /* ------------------------------------------------------------- visibility */

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.nodeType !== 1) return false;

    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
      return false;
    }
    if (Number(style.opacity) === 0) return false;

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;

    return true;
  }

  function isDisabled(el) {
    return !!(el.disabled || el.getAttribute?.("aria-disabled") === "true");
  }

  /* ------------------------------------------------------------- naming */

  function accessibleName(el) {
    const aria = el.getAttribute?.("aria-label");
    if (aria && aria.trim()) return aria.trim();

    const labelledBy = el.getAttribute?.("aria-labelledby");
    if (labelledBy) {
      const names = labelledBy
        .split(/\s+/)
        .map((id) => el.ownerDocument.getElementById(id)?.textContent?.trim())
        .filter(Boolean);
      if (names.length) return names.join(" ");
    }

    if (el.id) {
      const label = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label?.textContent?.trim()) return label.textContent.trim();
    }

    const wrappingLabel = el.closest?.("label");
    if (wrappingLabel?.textContent?.trim()) return wrappingLabel.textContent.trim();

    const tag = el.tagName;
    if (tag === "INPUT") {
      const type = (el.type || "").toLowerCase();
      if (type === "submit" || type === "button" || type === "reset") {
        return el.value || type;
      }
      if (type === "image") return el.alt || "image button";
    }

    const placeholder = el.getAttribute?.("placeholder");
    if (placeholder?.trim()) return placeholder.trim();

    const title = el.getAttribute?.("title");
    if (title?.trim()) return title.trim();

    if (el.tagName === "IMG") return el.alt || "";

    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, MAX_TEXT);

    const alt = el.getAttribute?.("alt");
    return alt ? String(alt) : "";
  }

  function roleOf(el) {
    const explicit = el.getAttribute?.("role");
    if (explicit) return explicit;

    const tag = el.tagName.toLowerCase();
    const type = (el.type || "").toLowerCase();

    switch (tag) {
      case "a":
        return el.hasAttribute("href") ? "link" : "generic";
      case "button":
        return "button";
      case "input":
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        if (type === "submit" || type === "button" || type === "reset") return "button";
        if (type === "range") return "slider";
        if (type === "search") return "searchbox";
        if (type === "file") return "file";
        if (["email", "tel", "url", "text", "password", "number", ""].includes(type)) return "textbox";
        return "textbox";
      case "select":
        return el.multiple ? "listbox" : "combobox";
      case "textarea":
        return "textbox";
      case "img":
        return "img";
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return "heading";
      case "nav":
        return "navigation";
      case "main":
        return "main";
      case "header":
        return "banner";
      case "footer":
        return "contentinfo";
      case "aside":
        return "complementary";
      case "form":
        return "form";
      case "table":
        return "table";
      case "ul":
      case "ol":
        return "list";
      case "li":
        return "listitem";
      case "label":
        return "label";
      case "summary":
        return "button";
      case "dialog":
        return "dialog";
      default:
        if (el.isContentEditable) return "textbox";
        return "generic";
    }
  }

  const INTERACTIVE_ROLES = new Set([
    "link",
    "button",
    "checkbox",
    "radio",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "slider",
    "file",
    "switch",
    "tab",
    "menuitem",
    "option",
    "spinbutton",
  ]);

  function isInteractive(el) {
    if (INTERACTIVE_ROLES.has(roleOf(el))) return true;
    if (el.hasAttribute?.("onclick")) return true;
    if (el.hasAttribute?.("tabindex") && el.getAttribute("tabindex") !== "-1") return true;
    if (el.isContentEditable) return true;
    return false;
  }

  /* ------------------------------------------------------------ the index */

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "TITLE", "BR"]);

  /**
   * Build the ordered list of "interesting" elements. The position in this
   * array IS the ref number, so this must stay deterministic.
   */
  function buildIndex(root = document, includeHidden = false) {
    const out = [];
    const walker = document.createTreeWalker(
      root.body || root.documentElement || root,
      NodeFilter.SHOW_ELEMENT,
      {
        acceptNode(node) {
          if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (!includeHidden && !isVisible(node)) {
            // Hidden but may contain visible children? In practice display:none
            // hides the whole subtree, so rejecting is correct and much faster.
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );

    let node = walker.currentNode;
    if (node && node.nodeType === 1 && node !== root.body) out.push(node);

    while ((node = walker.nextNode())) out.push(node);

    return out;
  }

  function refFor(el, index) {
    const i = index ? index.indexOf(el) : buildIndex().indexOf(el);
    return i >= 0 ? `e${i}` : null;
  }

  /* ------------------------------------------------------------- describing */

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      top: Math.round(r.top),
      left: Math.round(r.left),
    };
  }

  function describe(el, index) {
    const role = roleOf(el);
    const name = accessibleName(el);
    const ref = index ? refFor(el, index) : null;
    const parts = [];
    if (ref) parts.push(`[${ref}]`);
    parts.push(role);
    if (name) parts.push(JSON.stringify(name));

    const attrs = [];
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const type = (el.type || "text").toLowerCase();
      if (type !== "text") attrs.push(type);
      if (el.value && type !== "password") attrs.push(`value=${JSON.stringify(String(el.value).slice(0, 120))}`);
      if (el.checked) attrs.push("checked");
      if (el.readOnly) attrs.push("readonly");
    }
    if (el.tagName === "A" && el.href) attrs.push(`href=${JSON.stringify(el.getAttribute("href") || "")}`);
    if (el.tagName === "SELECT") {
      const opt = el.options?.[el.selectedIndex];
      if (opt) attrs.push(`selected=${JSON.stringify(opt.textContent?.trim() || "")}`);
    }
    if (isDisabled(el)) attrs.push("disabled");
    if (el.getAttribute?.("aria-expanded") === "true") attrs.push("expanded");
    if (attrs.length) parts.push(`(${attrs.join(", ")})`);

    return parts.join(" ");
  }

  function summarize(el, index) {
    return {
      ref: index ? refFor(el, index) : null,
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      name: accessibleName(el).slice(0, 300),
      id: el.id || undefined,
      classes: el.className && typeof el.className === "string" ? el.className.slice(0, 200) : undefined,
      type: el.type || undefined,
      value:
        el.value !== undefined && el.tagName !== "SELECT"
          ? String(el.value).slice(0, 200)
          : el.tagName === "SELECT"
            ? el.options?.[el.selectedIndex]?.textContent?.trim()
            : undefined,
      href: el.href || undefined,
      placeholder: el.getAttribute?.("placeholder") || undefined,
      checked: typeof el.checked === "boolean" ? el.checked : undefined,
      disabled: isDisabled(el) || undefined,
      visible: isVisible(el),
      rect: rectOf(el),
    };
  }

  /* -------------------------------------------------------------- snapshot */

  function snapshot(opts = {}) {
    const {
      maxDepth = 12,
      maxNodes = 1200,
      selector = null,
      includeText = true,
      includeHidden = false,
    } = opts;

    const root = selector ? document.querySelector(selector) : document.body || document.documentElement;
    if (!root) return { ok: false, error: `No element matches "${selector}"` };

    const index = buildIndex(document, includeHidden);
    const lines = [];
    let nodes = 0;
    let truncated = false;

    function walk(el, depth) {
      if (nodes >= maxNodes) {
        truncated = true;
        return;
      }
      if (depth > maxDepth) return;
      if (!includeHidden && !isVisible(el)) return;
      if (SKIP_TAGS.has(el.tagName)) return;

      const interactive = isInteractive(el);
      const role = roleOf(el);
      const name = accessibleName(el);
      const isLandmark = ["heading", "main", "navigation", "banner", "contentinfo", "dialog", "form", "table"].includes(
        role,
      );

      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" ");

      // A block that only wraps text (h1, p, li, span...) is worth showing even
      // though it is not interactive: that text is what the page says.
      // Skip the snapshot root and layout containers, whose "text" is just the
      // concatenation of everything inside them.
      const isContainer = el === root || ["HTML", "BODY", "MAIN", "SECTION", "ARTICLE", "DIV"].includes(el.tagName);
      const isTextBlock = !!directText && directText.length >= 2 && !isContainer;

      const showNode = interactive || isLandmark || (includeText && isTextBlock) || (includeText && role === "heading");

      if (showNode) {
        nodes++;
        const indent = "  ".repeat(Math.min(depth, 20));
        const ref = interactive ? refFor(el, index) : null;
        let line = `${indent}${ref ? `[${ref}] ` : ""}${role}`;
        if (name) line += ` ${JSON.stringify(name)}`;

        const extra = [];
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          const type = (el.type || "text").toLowerCase();
          if (type !== "text") extra.push(type);
          if (el.value && type !== "password") extra.push(`value=${JSON.stringify(String(el.value).slice(0, 120))}`);
          if (el.checked) extra.push("checked");
        }
        if (el.tagName === "A" && el.getAttribute("href")) {
          extra.push(`href=${JSON.stringify(el.getAttribute("href").slice(0, 120))}`);
        }
        if (isDisabled(el)) extra.push("disabled");
        if (extra.length) line += ` (${extra.join(", ")})`;

        // For headings and plain text blocks, the text IS the useful content.
        // Only add it once: the accessible name already contains it when the
        // element has no aria-label of its own.
        const textIsTheName = !el.getAttribute?.("aria-label") && !el.getAttribute?.("placeholder");
        if (role === "heading" && directText) {
          line = `${indent}${role} ${JSON.stringify(directText.slice(0, 200))}`;
        } else if (includeText && isTextBlock && !interactive && !textIsTheName) {
          line += `  ${JSON.stringify(directText.slice(0, 200))}`;
        } else if (includeText && isTextBlock && !interactive) {
          // name already is the text; drop the duplicated role prefix
          line = `${indent}text ${JSON.stringify(directText.slice(0, 200))}`;
        }
        lines.push(line);
      }

      for (const child of el.children) walk(child, depth + 1);
    }

    walk(root, 0);

    return {
      ok: true,
      url: location.href,
      title: document.title,
      nodeCount: nodes,
      truncated,
      refCount: index.length,
      formatted: lines.join("\n"),
    };
  }

  /* --------------------------------------------------------------- resolve */

  function findByText(text, { exact = false, root = document } = {}) {
    const needle = exact ? text : text.toLowerCase();
    const index = buildIndex();
    const matches = [];

    for (const el of index) {
      const own = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent)
        .join(" ");
      const hay = (own || el.innerText || el.textContent || "").trim();
      if (!hay) continue;

      const hit = exact ? hay === text : hay.toLowerCase().includes(needle);
      if (!hit) continue;

      // Prefer the most specific (deepest) element containing the text.
      if (matches.some((m) => m.contains(el))) continue;
      matches.push(el);
    }

    void root;
    return matches;
  }

  function resolve(target = {}) {
    const { ref, selector, text, xpath, index = 0 } = target;
    let el = null;
    let via = "";

    if (ref) {
      const m = /^e(\d+)$/i.exec(String(ref).trim());
      if (!m) return { ok: false, error: `Invalid ref "${ref}". Expected e0, e1, ...` };
      const idx = Number(m[1]);
      const list = buildIndex();
      el = list[idx] || null;
      via = `ref ${ref}`;
      if (!el) {
        return {
          ok: false,
          error: `Ref "${ref}" is out of range (page has ${list.length} indexed elements). Run browser_snapshot again.`,
        };
      }
    } else if (selector) {
      try {
        const list = document.querySelectorAll(selector);
        el = list[index] || null;
      } catch (err) {
        return { ok: false, error: `Invalid selector "${selector}": ${err.message}` };
      }
      via = `selector ${selector}`;
    } else if (xpath) {
      try {
        const res = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        el = res.snapshotItem(index);
      } catch (err) {
        return { ok: false, error: `Invalid xpath "${xpath}": ${err.message}` };
      }
      via = `xpath ${xpath}`;
    } else if (text) {
      const matches = findByText(text);
      el = matches[index] || null;
      via = `text ${JSON.stringify(text)}`;
    } else {
      return { ok: false, error: "No target given. Pass ref, selector, text or xpath." };
    }

    if (!el) {
      return { ok: false, error: `Nothing matched ${via}.` };
    }

    const index2 = buildIndex();
    const rect = rectOf(el);

    return {
      ok: true,
      via,
      ref: refFor(el, index2),
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      name: accessibleName(el).slice(0, 300),
      describe: describe(el, index2),
      rect,
      center: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
      visible: isVisible(el),
      disabled: isDisabled(el),
      inViewport:
        rect.y >= 0 && rect.x >= 0 && rect.y + rect.height <= innerHeight && rect.x + rect.width <= innerWidth,
    };
  }

  /** Scroll an element into view and re-measure. */
  function scrollTo(target, block = "center") {
    const found = resolve(target);
    if (!found.ok) return found;

    // Re-resolve to the element itself, then scroll.
    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (el) el.scrollIntoView({ block, inline: "center", behavior: "instant" });

    const rect = el ? rectOf(el) : found.rect;
    return {
      ...found,
      rect,
      center: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
      scrolled: true,
    };
  }

  /* ----------------------------------------------------------------- query */

  function query(opts = {}) {
    const { selector, xpath, text, role, all = true, limit = 30, includeHidden = false } = opts;
    const index = buildIndex(document, includeHidden);
    let list = [];

    if (selector) {
      try {
        list = Array.from(document.querySelectorAll(selector));
      } catch (err) {
        return { ok: false, error: `Invalid selector: ${err.message}` };
      }
    } else if (xpath) {
      try {
        const res = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < res.snapshotLength; i++) list.push(res.snapshotItem(i));
      } catch (err) {
        return { ok: false, error: `Invalid xpath: ${err.message}` };
      }
    } else if (text) {
      list = findByText(text);
    } else if (role) {
      list = index.filter((el) => roleOf(el) === role);
    } else {
      list = index.filter((el) => isInteractive(el));
    }

    if (!includeHidden) list = list.filter((el) => el.nodeType === 1 && isVisible(el));
    if (!all) list = list.slice(0, 1);

    const sliced = list.slice(0, limit);
    return {
      ok: true,
      total: list.length,
      returned: sliced.length,
      results: sliced.map((el) => summarize(el, index)),
    };
  }

  function find(opts = {}) {
    const { text, exact = false, limit = 20 } = opts;
    const index = buildIndex();
    const matches = findByText(text, { exact });
    return {
      ok: true,
      total: matches.length,
      results: matches.slice(0, limit).map((el) => summarize(el, index)),
    };
  }

  /* ------------------------------------------------------------------ text */

  function getText(opts = {}) {
    const { selector = null, maxChars = 20000 } = opts;
    const el = selector ? document.querySelector(selector) : document.body;
    if (!el) return { ok: false, error: `No element matches "${selector}"` };

    const raw = el.innerText || el.textContent || "";
    const text = raw
      .split("\n")
      .map((l) => l.replace(/[ \t]+/g, " ").trim())
      .filter(Boolean)
      .join("\n");

    return {
      ok: true,
      length: text.length,
      truncated: text.length > maxChars,
      text: text.slice(0, maxChars),
    };
  }

  function getHtml(opts = {}) {
    const { selector = null, maxChars = 60000, outer = true } = opts;
    const el = selector ? document.querySelector(selector) : document.documentElement;
    if (!el) return { ok: false, error: `No element matches "${selector}"` };
    const html = outer ? el.outerHTML : el.innerHTML;
    return {
      ok: true,
      length: html.length,
      truncated: html.length > maxChars,
      html: html.slice(0, maxChars),
    };
  }

  function pageInfo() {
    const doc = document.scrollingElement || document.documentElement;
    return {
      ok: true,
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      document: {
        width: Math.round(doc.scrollWidth),
        height: Math.round(doc.scrollHeight),
      },
      lang: document.documentElement.lang || null,
      charset: document.characterSet,
      frames: window.frames.length,
      forms: document.forms.length,
      links: document.links.length,
      images: document.images.length,
      focused: document.activeElement ? describe(document.activeElement) : null,
      selection: String(window.getSelection?.() || "").slice(0, 500),
    };
  }

  /* --------------------------------------------------------------- frames */

  function frames() {
    const out = [{ index: 0, url: location.href, name: "", crossOrigin: false, top: true }];
    let i = 0;
    for (const f of document.querySelectorAll("iframe, frame")) {
      i++;
      let url = "";
      let crossOrigin = false;
      try {
        url = f.contentWindow?.location?.href || f.src || "";
        crossOrigin = false;
      } catch {
        url = f.src || "(cross-origin)";
        crossOrigin = true;
      }
      out.push({
        index: i,
        url,
        name: f.name || f.id || "",
        crossOrigin,
        rect: rectOf(f),
      });
    }
    return { ok: true, count: out.length, frames: out };
  }

  /* -------------------------------------------------------------- storage */

  function storage(op = {}) {
    const { action, area = "local", key, value, filter } = op;
    const store = area === "session" ? sessionStorage : localStorage;

    if (area === "indexeddb") {
      return {
        ok: false,
        error: "IndexedDB needs the async API; use browser_eval with indexedDB.open() instead.",
      };
    }

    if (action === "get" || action === "keys") {
      const out = {};
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (key && k !== key) continue;
        if (filter && !k.includes(filter)) continue;
        const v = store.getItem(k);
        out[k] = v && v.length > 4000 ? `${v.slice(0, 4000)}...` : v;
      }
      return { ok: true, area, count: Object.keys(out).length, items: out };
    }

    if (action === "set") {
      if (!key) return { ok: false, error: "key is required for set" };
      store.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
      return { ok: true, area, set: key };
    }

    if (action === "remove") {
      store.removeItem(key);
      return { ok: true, area, removed: key };
    }

    if (action === "clear") {
      const n = store.length;
      store.clear();
      return { ok: true, area, cleared: n };
    }

    return { ok: false, error: `Unknown action "${action}"` };
  }

  /* ------------------------------------------------------------ highlight */

  function highlight(opts = {}) {
    const { color = "#ff00ff", durationMs = 1500 } = opts;
    const found = resolve(opts.target || opts);
    if (!found.ok) return found;

    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (!el) return { ok: false, error: "element vanished" };

    const rect = el.getBoundingClientRect();
    const box = document.createElement("div");
    box.setAttribute("data-bmcp-highlight", "1");
    Object.assign(box.style, {
      position: "fixed",
      left: `${rect.left - 3}px`,
      top: `${rect.top - 3}px`,
      width: `${rect.width + 6}px`,
      height: `${rect.height + 6}px`,
      border: `2px solid ${color}`,
      background: `${color}22`,
      borderRadius: "3px",
      zIndex: "2147483647",
      pointerEvents: "none",
      transition: "opacity 200ms",
      boxShadow: `0 0 0 2px #fff8, 0 0 12px ${color}88`,
    });
    document.documentElement.appendChild(box);
    setTimeout(() => {
      box.style.opacity = "0";
      setTimeout(() => box.remove(), 220);
    }, durationMs);

    return { ok: true, highlighted: found.describe, rect: found.rect };
  }

  /* ---------------------------------------------------------- dom actions */

  function clickDom(opts = {}) {
    const found = resolve(opts.target || opts);
    if (!found.ok) return found;

    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (!el) return { ok: false, error: "element vanished" };

    if (opts.scrollIntoView !== false) el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus?.();

    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    // Hit-test so we can report occlusion instead of silently clicking nothing.
    const top = typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null;
    const covered = !!top && top !== el && !el.contains(top) && !top.contains(el);

    const button = opts.button || "left";
    const clickCount = opts.clickCount || 1;
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: button === "right" ? 2 : button === "middle" ? 1 : 0,
      detail: clickCount,
      ctrlKey: (opts.modifiers || []).includes("Control"),
      shiftKey: (opts.modifiers || []).includes("Shift"),
      altKey: (opts.modifiers || []).includes("Alt"),
      metaKey: (opts.modifiers || []).includes("Meta"),
    };

    const eventName = button === "right" ? "contextmenu" : button === "middle" ? "auxclick" : "click";

    el.dispatchEvent(new PointerEvent("pointerdown", init));
    el.dispatchEvent(new MouseEvent("mousedown", init));
    el.dispatchEvent(new PointerEvent("pointerup", init));
    el.dispatchEvent(new MouseEvent("mouseup", init));
    for (let i = 0; i < clickCount; i++) {
      el.dispatchEvent(new MouseEvent(eventName, { ...init, detail: i + 1 }));
      if (button === "left") el.dispatchEvent(new MouseEvent("dblclick", { ...init, detail: i + 1 }));
    }

    return {
      ok: true,
      clicked: found.describe,
      covered,
      coveredBy: covered ? describe(top) : null,
      at: { x: Math.round(cx), y: Math.round(cy) },
    };
  }

  /**
   * Native value setter for a field.
   *
   * React and Vue install their own value property on the element, so writing
   * el.value directly can be swallowed. Calling the prototype's setter bypasses
   * the instance wrapper, which is what makes controlled inputs notice a change.
   */
  function nativeValueSetter(el) {
    try {
      const protoName = el.tagName === "INPUT" ? "HTMLInputElement" : "HTMLTextAreaElement";
      const ctor = globalThis[protoName];
      const setter = ctor && Object.getOwnPropertyDescriptor(ctor.prototype, "value")?.set;
      if (setter) return setter;
    } catch {
      /* fall through */
    }
    return null;
  }

  function setFieldValue(el, value) {
    const setter = nativeValueSetter(el);
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function typeDom(opts = {}) {
    const { text = "", clear = true, submit = false, delayMs = 0 } = opts;
    const found = resolve(opts.target || opts);
    if (!found.ok) return found;

    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (!el) return { ok: false, error: "element vanished" };

    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus?.();

    const isInput = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const isEditable = el.isContentEditable;

    if (clear) {
      if (isInput) {
        setFieldValue(el, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (isEditable) {
        el.textContent = "";
        el.dispatchEvent(new InputEvent("input", { bubbles: true }));
      }
    }

    if (isInput) {
      const next = clear ? text : `${el.value}${text}`;
      setFieldValue(el, next);

      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (isEditable) {
      if (document.execCommand && delayMs === 0) {
        try {
          document.execCommand("insertText", false, text);
        } catch {
          el.textContent = `${clear ? "" : el.textContent}${text}`;
        }
      } else {
        el.textContent = `${clear ? "" : el.textContent}${text}`;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    } else {
      return {
        ok: false,
        error: `${found.describe} is not a text field. Use browser_eval or target an input.`,
      };
    }

    if (submit) {
      const kinit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent("keydown", kinit));
      el.dispatchEvent(new KeyboardEvent("keypress", kinit));
      el.dispatchEvent(new KeyboardEvent("keyup", kinit));
      const form = el.closest("form");
      if (form && typeof form.requestSubmit === "function") {
        try {
          form.requestSubmit();
        } catch {
          /* validation may block; the key events already fired */
        }
      }
    }

    return { ok: true, typed: text.length, target: found.describe, submitted: submit };
  }

  function pressKeyDom(opts = {}) {
    const { key, times = 1 } = opts;
    const parts = String(key).split("+").map((p) => p.trim());
    const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
    const main = parts[parts.length - 1];

    const init = {
      key: main,
      code: main.length === 1 ? `Key${main.toUpperCase()}` : main,
      bubbles: true,
      cancelable: true,
      ctrlKey: mods.includes("ctrl") || mods.includes("control"),
      shiftKey: mods.includes("shift"),
      altKey: mods.includes("alt"),
      metaKey: mods.includes("meta") || mods.includes("cmd"),
    };

    const target = document.activeElement || document.body;
    for (let i = 0; i < times; i++) {
      target.dispatchEvent(new KeyboardEvent("keydown", init));
      target.dispatchEvent(new KeyboardEvent("keypress", init));
      target.dispatchEvent(new KeyboardEvent("keyup", init));
    }
    return { ok: true, pressed: key, times, target: describe(target) };
  }

  function hoverDom(opts = {}) {
    const found = resolve(opts.target || opts);
    if (!found.ok) return found;
    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (!el) return { ok: false, error: "element vanished" };

    const rect = el.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      view: window,
    };
    el.dispatchEvent(new PointerEvent("pointerover", init));
    el.dispatchEvent(new MouseEvent("mouseover", init));
    el.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
    el.dispatchEvent(new MouseEvent("mousemove", init));
    return { ok: true, hovered: found.describe };
  }

  function scrollDom(opts = {}) {
    const { deltaY = 0, deltaX = 0, to, behavior = "instant" } = opts;

    if (to) {
      const doc = document.scrollingElement || document.documentElement;
      if (to === "top") window.scrollTo({ top: 0, behavior });
      else if (to === "bottom") window.scrollTo({ top: doc.scrollHeight, behavior });
      else if (to === "left") window.scrollTo({ left: 0, behavior });
      else window.scrollTo({ left: doc.scrollWidth, behavior });
      return { ok: true, scrolledTo: to, position: { x: scrollX, y: scrollY } };
    }

    if (opts.target && (opts.target.ref || opts.target.selector || opts.target.text)) {
      const found = scrollTo(opts.target);
      if (!found.ok) return found;
      return { ok: true, scrolledTo: found.describe, rect: found.rect };
    }

    window.scrollBy({ left: deltaX, top: deltaY, behavior });
    return { ok: true, scrolledBy: { deltaX, deltaY }, position: { x: scrollX, y: scrollY } };
  }

  function selectOptionDom(opts = {}) {
    const found = resolve(opts.target || opts);
    if (!found.ok) return found;
    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (!el || el.tagName !== "SELECT") {
      return { ok: false, error: "Target is not a <select> element." };
    }

    const wanted = opts.values || (opts.value != null ? [opts.value] : opts.label != null ? [opts.label] : []);
    const chosen = [];

    for (const opt of el.options) {
      let match = false;
      if (opts.optionIndex != null) match = opt.index === opts.optionIndex;
      else if (opts.value != null) match = opt.value === opts.value;
      else if (opts.label != null) match = (opt.textContent || "").trim() === opts.label;
      if (match) {
        if (!el.multiple) {
          el.selectedIndex = opt.index;
          chosen.push(opt.value);
          break;
        }
        opt.selected = true;
        chosen.push(opt.value);
      }
    }

    if (!chosen.length && opts.optionIndex == null && opts.value == null && opts.label == null && wanted.length) {
      for (const w of wanted) {
        for (const opt of el.options) {
          if (opt.value === w || (opt.textContent || "").trim() === w) {
            opt.selected = true;
            chosen.push(opt.value);
          }
        }
      }
    }

    if (!chosen.length) {
      return {
        ok: false,
        error: "No option matched.",
        available: Array.from(el.options).slice(0, 30).map((o) => ({ value: o.value, label: o.textContent?.trim() })),
      };
    }

    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, selected: chosen, target: found.describe };
  }

  function setCheckedDom(opts = {}) {
    const found = resolve(opts.target || opts);
    if (!found.ok) return found;
    const list = buildIndex();
    const idx = found.ref ? Number(found.ref.slice(1)) : -1;
    const el = idx >= 0 ? list[idx] : null;
    if (!el) return { ok: false, error: "element vanished" };

    const want = opts.checked !== false;
    if (el.checked === want) return { ok: true, target: found.describe, checked: want, changed: false };

    // Native click drives the browser's own toggle plus any framework handler.
    if (typeof el.click === "function") el.click();

    if (el.checked !== want) {
      el.checked = want;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { ok: true, target: found.describe, checked: el.checked, changed: true };
  }

  function waitForDom(opts = {}) {
    const { selector, gone = false, text, state, timeoutMs = 20000, pollMs = 250 } = opts;
    const started = Date.now();

    return new Promise((resolvePromise) => {
      const check = () => {
        if (state === "load" && document.readyState === "complete") return true;
        if (state === "domcontentloaded" && document.readyState !== "loading") return true;

        if (selector) {
          const found = !!document.querySelector(selector);
          if (gone ? !found : found) return true;
        }
        if (text) {
          const body = document.body?.innerText || "";
          if (body.includes(text)) return true;
        }
        if (!selector && !text && !state) return true;
        return false;
      };

      const tick = () => {
        if (check()) {
          return resolvePromise({ ok: true, waitedMs: Date.now() - started, condition: opts });
        }
        if (Date.now() - started > timeoutMs) {
          return resolvePromise({
            ok: false,
            error: `Timed out after ${timeoutMs}ms waiting for ${JSON.stringify({
              selector,
              gone,
              text,
              state,
            })}`,
            waitedMs: Date.now() - started,
          });
        }
        setTimeout(tick, pollMs);
      };
      tick();
    });
  }

  /* ---------------------------------------------------------------- export */

  globalThis.__bmcp = {
    version: 1,
    buildIndex,
    snapshot,
    resolve,
    scrollTo,
    query,
    find,
    getText,
    getHtml,
    pageInfo,
    frames,
    storage,
    highlight,
    clickDom,
    typeDom,
    pressKeyDom,
    hoverDom,
    scrollDom,
    selectOptionDom,
    setCheckedDom,
    waitForDom,
    describe,
    isVisible,
  };
})();
