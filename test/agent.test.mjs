#!/usr/bin/env node
/**
 * DOM agent unit test.
 *
 * The agent is the most bug-prone part (refs, visibility, name computation),
 * so it gets tested against a minimal fake DOM rather than only in a browser.
 *
 *   node test/agent.test.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const AGENT = join(ROOT, "extension", "content", "agent.js");

let passed = 0;
let failed = 0;

function assert(cond, name, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}${detail ? `  ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ""}`);
  }
}

/* --------------------------------------------------------------- fake DOM */

class FakeNode {
  constructor(tag, attrs = {}, text = "") {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.attributes = attrs;
    this.childNodes = [];
    this.children = [];
    this.parentElement = null;
    this.style = {};
    this.id = attrs.id || "";
    this.className = attrs.class || "";
    this.isConnected = true;
    this.ownerDocument = null;
    this._text = text;
    this.listeners = {};
    this.value = attrs.value ?? "";
    this.checked = !!attrs.checked;
    this.disabled = !!attrs.disabled;
    this.readOnly = !!attrs.readonly;
    this.type = attrs.type || (this.tagName === "INPUT" ? "text" : "");
    this.href = attrs.href || "";
    this.placeholder = attrs.placeholder || "";
    this.selectedIndex = 0;
    this.options = [];
    this.multiple = false;
    this.isContentEditable = !!attrs.contenteditable;
  }

  get innerText() {
    return this.textContent;
  }

  get textContent() {
    const own = this._text || "";
    const kids = this.children.map((c) => c.textContent).join(" ");
    return [own, kids].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  }

  append(...nodes) {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
      this.childNodes.push(n);
    }
    return this;
  }

  appendChild(node) {
    return this.append(node);
  }

  setAttribute(k, v) {
    this.attributes[k] = v;
  }

  getAttribute(k) {
    return this.attributes[k] ?? null;
  }

  hasAttribute(k) {
    return k in this.attributes;
  }

  contains(other) {
    if (other === this) return true;
    return this.children.some((c) => c.contains?.(other));
  }

  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel === "label" && cur.tagName === "LABEL") return cur;
      if (sel === "form" && cur.tagName === "FORM") return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector() {
    return null;
  }

  getBoundingClientRect() {
    const w = this.attributes.width != null ? Number(this.attributes.width) : 100;
    const h = this.attributes.height != null ? Number(this.attributes.height) : 20;
    const x = this.attributes.x != null ? Number(this.attributes.x) : 10;
    const y = this.attributes.y != null ? Number(this.attributes.y) : 10;
    return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
  }

  scrollIntoView() {}

  focus() {}

  dispatchEvent(ev) {
    for (const fn of this.listeners[ev.type] || []) fn(ev);
    return true;
  }

  addEventListener(t, fn) {
    (this.listeners[t] ||= []).push(fn);
  }

  remove() {
    this.isConnected = false;
  }

  getElementsByTagName() {
    return [];
  }
}

function buildDocument() {
  const body = new FakeNode("body");

  const form = new FakeNode("form");
  const heading = new FakeNode("h1", {}, "Sign in to your account");
  const label = new FakeNode("label", { for: "email" }, "Email address");
  const email = new FakeNode("input", { id: "email", type: "email", placeholder: "you@example.com" });
  const pass = new FakeNode("input", { id: "pw", type: "password", value: "secret123" });
  const submit = new FakeNode("button", { type: "submit" }, "Sign in");
  const hidden = new FakeNode("div", { class: "hidden" });
  const link = new FakeNode("a", { href: "/forgot" }, "Forgot password?");

  // A div that only wraps text: should surface as text, not as a target.
  const para = new FakeNode("p", {}, "By continuing you agree to the terms.");

  form.append(label, email, pass, submit);
  body.append(heading, form, hidden, link, para);

  const doc = {
    body,
    documentElement: body,
    title: "Test page",
    readyState: "complete",
    characterSet: "UTF-8",
    forms: [form],
    links: [link],
    images: [],
    activeElement: email,
    createTreeWalker(root) {
      // Depth-first over the fake tree.
      const nodes = [];
      const walk = (n) => {
        for (const c of n.children) {
          nodes.push(c);
          walk(c);
        }
      };
      walk(root);
      let i = -1;
      return {
        get currentNode() {
          return root;
        },
        nextNode() {
          i++;
          return nodes[i] || null;
        },
      };
    },
    querySelectorAll(sel) {
      const all = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (matches(c, sel)) all.push(c);
          walk(c);
        }
      };
      walk(body);
      return all;
    },
    querySelector(sel) {
      return doc.querySelectorAll(sel)[0] || null;
    },
    getElementById(id) {
      const all = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.id === id) all.push(c);
          walk(c);
        }
      };
      walk(body);
      return all[0] || null;
    },
    evaluate() {
      return { snapshotItem: () => null, snapshotLength: 0 };
    },
    createElement(tag) {
      return new FakeNode(tag);
    },
    elementFromPoint() {
      return null;
    },
  };

  // hidden node must report display:none
  hidden.style.display = "none";

  const attachDoc = (n) => {
    n.ownerDocument = doc;
    n.children.forEach(attachDoc);
  };
  attachDoc(body);

  return doc;
}

function matches(el, sel) {
  if (!sel) return false;
  const single = sel.split(",").map((s) => s.trim());
  return single.some((s) => {
    if (s.startsWith("#")) return el.id === s.slice(1);
    if (s.startsWith(".")) return el.className.split(/\s+/).includes(s.slice(1));
    if (s === "input[type=file]") return el.tagName === "INPUT" && el.type === "file";
    return el.tagName === s.toUpperCase();
  });
}

/* ------------------------------------------------------------------ harness */

function runAgent() {
  const code = readFileSync(AGENT, "utf8");
  const doc = buildDocument();

  const sandbox = {
    document: doc,
    location: { href: "https://test.example/login" },
    navigator: { clipboard: { readText: async () => "clip", writeText: async () => {} } },
    window: null,
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
    scrollBy() {},
    getComputedStyle(el) {
      return { display: el.style.display || "block", visibility: "visible", opacity: "1" };
    },
    NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    CSS: { escape: (s) => s },
    XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    KeyboardEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    MouseEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    PointerEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    Event: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.frames = [];
  sandbox.top = sandbox;
  sandbox.getSelection = () => "";

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "agent.js" });
  return { agent: sandbox.__bmcp, doc, sandbox };
}

/* -------------------------------------------------------------------- tests */

async function main() {
  console.log("\n=== DOM agent tests ===\n");

const { agent, doc, sandbox } = runAgent();

assert(!!agent, "agent installs itself as globalThis.__bmcp");

const snap = agent.snapshot({ includeHidden: false });
assert(snap.ok === true, "snapshot succeeds");
assert(snap.title === "Test page", "snapshot reports the title");
assert(/\[e\d+\]/.test(snap.formatted), "snapshot contains refs", snap.formatted.split("\n")[0]);
assert(/heading/.test(snap.formatted), "snapshot includes the heading role");
assert(/textbox/.test(snap.formatted), "snapshot includes textbox role");
assert(/button/.test(snap.formatted), "snapshot includes button role");
assert(/link/.test(snap.formatted), "snapshot includes link role");
assert(/Sign in to your account/.test(snap.formatted), "snapshot includes heading text");
assert(!/hidden/.test(snap.formatted), "snapshot omits hidden nodes");

// The password value must never be leaked.
assert(!/secret123/.test(snap.formatted), "password values are never exposed");

// Refs must be stable across calls (deterministic index).
const snap2 = agent.snapshot({ includeHidden: false });
const refs1 = [...snap.formatted.matchAll(/\[(e\d+)\]/g)].map((m) => m[1]);
const refs2 = [...snap2.formatted.matchAll(/\[(e\d+)\]/g)].map((m) => m[1]);
assert(JSON.stringify(refs1) === JSON.stringify(refs2), "refs are stable between snapshots", refs1.join(","));

// resolve by ref
const firstRef = refs1[0];
const resolved = agent.resolve({ ref: firstRef });
assert(resolved.ok === true, "resolve() accepts a ref", firstRef);
assert(resolved.ref === firstRef, "resolve() round-trips the ref");

// resolve by selector
const bySel = agent.resolve({ selector: "#email" });
assert(bySel.ok === true, "resolve() accepts a CSS selector");
assert(bySel.tag === "input", "resolve() reports the tag", bySel.tag);
assert(bySel.role === "textbox", "email input has role textbox", bySel.role);
assert(bySel.name.includes("Email") || bySel.name.includes("you@example"), "email input has an accessible name", bySel.name);

// resolve by text
const byText = agent.resolve({ text: "Forgot password" });
assert(byText.ok === true, "resolve() accepts text");
assert(byText.tag === "a", "text lookup found the link", byText.tag);

// bad ref
const badRef = agent.resolve({ ref: "e999" });
assert(badRef.ok === false && /out of range/.test(badRef.error), "out-of-range ref gives a clear error");

// nothing matched
const noMatch = agent.resolve({ selector: "#nope" });
assert(noMatch.ok === false, "unmatched selector reports failure");

// query by role
const buttons = agent.query({ role: "button" });
assert(buttons.ok && buttons.total === 1, "query by role finds the button", `total=${buttons.total}`);

// query returns structured summaries
const first = buttons.results[0];
assert(first.tag === "button" && first.role === "button", "query result has tag and role");
assert(typeof first.rect.x === "number", "query result has a bounding box");

// find
const found = agent.find({ text: "terms" });
assert(found.ok && found.total >= 1, "find() locates body text", `total=${found.total}`);

// text
const text = agent.getText({});
assert(text.ok && text.text.includes("Sign in to your account"), "getText returns readable text");
assert(!text.text.includes("secret123"), "getText does not leak the password value");

// page info
const info = agent.pageInfo();
assert(info.ok && info.url === "https://test.example/login", "pageInfo returns the url");
assert(info.viewport.width === 1280, "pageInfo returns the viewport");

// type into an input: the value must land
const typed = agent.typeDom({ target: { selector: "#email" }, text: "user@test.com", clear: true });
assert(typed.ok === true, "typeDom succeeds");
assert(doc.getElementById("email").value === "user@test.com", "typeDom sets the input value");

// clicking a button fires a real event
let clicked = 0;
const btn = doc.querySelector("button");
btn.addEventListener("click", () => clicked++);
const clickRes = agent.clickDom({ target: { selector: "button" } });
assert(clickRes.ok === true, "clickDom succeeds");
assert(clicked === 1, "clickDom dispatches a click event", `count=${clicked}`);

// setChecked
const cb = new FakeNode("input", { type: "checkbox" });
cb.checked = false;
cb.click = () => {
  cb.checked = !cb.checked;
};
doc.body.append(cb);
const checkRes = agent.setCheckedDom({ target: { selector: "input" }, checked: true });
assert(checkRes.ok === true, "setCheckedDom succeeds");

// storage
globalThis.chrome = undefined;
const store = new Map();
sandbox.localStorage = {
  get length() {
    return store.size;
  },
  key: (i) => [...store.keys()][i],
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, v),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};
sandbox.sessionStorage = sandbox.localStorage;

const setRes = agent.storage({ action: "set", area: "local", key: "token", value: "abc" });
assert(setRes.ok === true, "storage set works");
const getRes = agent.storage({ action: "get", area: "local" });
assert(getRes.ok && getRes.items.token === "abc", "storage get returns the value");

// highlight is purely visual
const hl = agent.highlight({ target: { selector: "button" } });
assert(hl.ok === true, "highlight succeeds");

// waitForDom resolves immediately when the condition already holds
const waited = await agent.waitForDom({ state: "load", timeoutMs: 500 });
assert(waited.ok === true, "waitForDom returns immediately on a loaded page");

// waitForDom times out cleanly
const timedOut = await agent.waitForDom({ selector: "#does-not-exist", timeoutMs: 250, pollMs: 50 });
assert(timedOut.ok === false && /Timed out/.test(timedOut.error), "waitForDom times out with a clear error");

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
