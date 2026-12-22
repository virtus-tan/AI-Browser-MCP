/** Read-only observation tools: what a human sees on screen. */

import { S, TAB_ARG, forward, forwardBrowser } from "./shared.js";

export const observeTools = [
  {
    name: "browser_snapshot",
    title: "Snapshot page",
    description:
      "Return a compact, numbered accessibility/DOM tree of the page, the way a screen reader sees it. " +
      "Interactive elements get refs like [e12] which you can pass to browser_click, browser_type, " +
      "browser_hover and the other interaction tools instead of guessing CSS selectors. " +
      "Prefer this over browser_get_html: it is far smaller and already filtered to what matters.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        maxDepth: S.int("How deep to walk the DOM. Default 12.", { minimum: 1, maximum: 60 }),
        maxNodes: S.int("Maximum nodes to include. Default 1200.", { minimum: 20, maximum: 8000 }),
        selector: S.str("Only snapshot inside this CSS selector."),
        includeText: S.bool("Include text content of non-interactive nodes. Default true."),
        includeHidden: S.bool("Include aria-hidden / display:none nodes. Default false."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "snapshot"),
  },

  {
    name: "browser_screenshot",
    title: "Screenshot",
    description:
      "Capture a PNG of the page and return it as an image. Use fullPage for the whole scrollable page, " +
      "or element to capture one element. This is the closest equivalent to the user looking at the screen.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        fullPage: S.bool("Capture the entire scrollable page instead of just the viewport."),
        selector: S.str("Capture only this element."),
        format: S.enum("Image format. Default png.", ["png", "jpeg", "webp"]),
        quality: S.int("Quality 0-100 for jpeg/webp. Default 80.", { minimum: 0, maximum: 100 }),
      },
    },
    run: async (bridge, args) => {
      const res = await forward(bridge, args, "screenshot", {}, { timeoutMs: 45000 });
      return res;
    },
  },

  {
    name: "browser_get_text",
    title: "Read page text",
    description:
      "Return the visible text of the page (or of one element), collapsed to readable lines. " +
      "Cheaper than a snapshot when you only need to read content.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        selector: S.str("Only read text inside this CSS selector."),
        maxChars: S.int("Truncate to this many characters. Default 20000.", { minimum: 200, maximum: 400000 }),
      },
    },
    run: (bridge, args) => forward(bridge, args, "get_text"),
  },

  {
    name: "browser_get_html",
    title: "Read HTML",
    description:
      "Return raw outerHTML of the page or of one element. Large â€” prefer browser_snapshot or browser_query " +
      "unless you specifically need markup (attributes, inline scripts, structure).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        selector: S.str("Only return this element's outerHTML. Default: whole document."),
        maxChars: S.int("Truncate to this many characters. Default 60000.", { minimum: 200, maximum: 2000000 }),
        outer: S.bool("Return outerHTML (default true) or innerHTML."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "get_html"),
  },

  {
    name: "browser_query",
    title: "Query elements",
    description:
      "Find elements by CSS selector, XPath, text content or ARIA role and return their refs, tag, text, " +
      "attributes, bounding box and visibility. Use this when you know what you are looking for; use " +
      "browser_snapshot when you want to explore.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        selector: S.str("CSS selector, e.g. \"button.submit\" or \"a[href*=login]\"."),
        xpath: S.str("XPath expression, e.g. \"//button[contains(., 'Save')]\"."),
        text: S.str("Match elements whose visible text contains this string."),
        role: S.str("ARIA role, e.g. button, link, textbox, checkbox."),
        all: S.bool("Return every match (default true). If false, only the first."),
        limit: S.int("Maximum matches. Default 30.", { minimum: 1, maximum: 500 }),
        includeHidden: S.bool("Include invisible matches. Default false."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "query"),
  },

  {
    name: "browser_find",
    title: "Find text on page",
    description:
      "Search the page for a string the way Ctrl+F does, and return the matching elements with refs so you " +
      "can scroll to or click them.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        text: S.str("Text to search for.", { required: true }),
        exact: S.bool("Match case and whole word. Default false."),
        limit: S.int("Maximum matches. Default 20.", { minimum: 1, maximum: 200 }),
      },
      required: ["text"],
    },
    run: (bridge, args) => forward(bridge, args, "find"),
  },

  {
    name: "browser_eval",
    title: "Run JavaScript",
    description:
      "Execute JavaScript in the page's main world and return the result as JSON. This is the power tool: " +
      "anything a human could do in the DevTools console. Awaited if it returns a Promise. " +
      "Wrap in an IIFE for multi-statement code.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        expression: S.str("JavaScript expression to evaluate.", { required: true }),
        awaitPromise: S.bool("Wait for a returned Promise. Default true."),
        timeoutMs: S.int("Abort after this many ms. Default 15000.", { minimum: 100, maximum: 120000 }),
      },
      required: ["expression"],
    },
    run: (bridge, args) => forward(bridge, args, "eval", {}, { timeoutMs: (args.timeoutMs || 15000) + 5000 }),
  },

  {
    name: "browser_console",
    title: "Read console log",
    description:
      "Return console messages (log, info, warn, error, debug) captured from the page, newest last. " +
      "Requires the CDP engine. Clears the buffer when clear is true.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        level: S.enum("Minimum level. Default all.", ["all", "info", "warn", "error"]),
        limit: S.int("Maximum messages. Default 100.", { minimum: 1, maximum: 2000 }),
        clear: S.bool("Clear the captured buffer after reading."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "console"),
  },

  {
    name: "browser_network",
    title: "Read network requests",
    description:
      "Return HTTP requests the page made (method, URL, status, type, size, duration), like the DevTools " +
      "Network panel. Optionally fetch a response body. Requires the CDP engine.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        filter: S.str("Only URLs containing this substring."),
        resourceType: S.enum("Only this resource type.", [
          "all",
          "document",
          "stylesheet",
          "script",
          "image",
          "font",
          "xhr",
          "fetch",
          "websocket",
          "media",
          "other",
        ]),
        limit: S.int("Maximum entries. Default 100.", { minimum: 1, maximum: 2000 }),
        clear: S.bool("Clear the captured buffer after reading."),
        bodyOf: S.str("Return the response body for the request whose URL contains this string."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "network"),
  },

  {
    name: "browser_wait_for",
    title: "Wait for the page",
    description:
      "Block until a condition is met: page load complete, a selector appears/disappears, or a text string " +
      "appears. Always prefer this over guessing with sleeps.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        selector: S.str("Wait for this CSS selector to exist."),
        gone: S.bool("Invert: wait until the selector disappears."),
        text: S.str("Wait until this text appears in the page."),
        state: S.enum("Wait for a load state.", ["load", "domcontentloaded", "networkidle"]),
        timeoutMs: S.int("Give up after this many ms. Default 20000.", { minimum: 100, maximum: 180000 }),
        pollMs: S.int("Poll interval. Default 250.", { minimum: 50, maximum: 5000 }),
      },
    },
    run: (bridge, args) =>
      forward(bridge, args, "wait_for", {}, { timeoutMs: (args.timeoutMs || 20000) + 8000 }),
  },

  {
    name: "browser_frames",
    title: "List frames",
    description:
      "List the iframes/frames in the page with their URLs and an index. Pass that index as the `frame` " +
      "argument of other tools to operate inside the frame.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: (bridge, args) => forward(bridge, args, "frames"),
  },

  {
    name: "browser_page_info",
    title: "Page metadata",
    description:
      "Return the tab's title, URL, ready state, viewport size, scroll position, document size, language, " +
      "charset, and whether the page is still loading.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: (bridge, args) => forward(bridge, args, "page_info"),
  },
];
