/** Navigation and window/tab lifecycle tools. */

import { S, TAB_ARG, forward, forwardBrowser, pickBrowser } from "./shared.js";

export const navTools = [
  {
    name: "browser_new_tab",
    title: "Open a new tab",
    description:
      "Open a new tab and return its new Tab ID. Pass url to load a page immediately. " +
      "Use active:false to open it in the background.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        url: S.str("URL to open. Default: the browser's new tab page."),
        active: S.bool("Focus the new tab. Default true."),
        windowId: S.int("Open inside this window instead of a new/focused one."),
        browser: S.str("Browser tag, e.g. \"K7\". Defaults to the focused browser."),
      },
    },
    run: async (bridge, args) => {
      const conn = pickBrowser(bridge, args);
      const result = await bridge.sendToBrowser(conn, "new_tab", {
        url: args.url,
        active: args.active !== false,
        windowId: args.windowId,
      });

      // The extension reports the new tab asynchronously; wait for the registry
      // to catch up so an immediate browser_tabs call already includes it.
      const rawTabId = result?.tabId;
      if (rawTabId != null) {
        const deadline = Date.now() + 3000;
        while (!conn.tabs.has(rawTabId) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
      }

      return result;
    },
  },

  {
    name: "browser_close_tab",
    title: "Close a tab",
    description: "Close one tab by its Tab ID.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: async (bridge, args) => {
      const { conn, tab } = bridge.registry.resolveTab(args.tab);
      const result = await bridge.sendToTab({ conn, tab }, "close_tab", {});
      // Drop it from the registry now so the next browser_tabs call cannot
      // report a tab that no longer exists.
      bridge.registry.forgetTab(conn, tab.tabId);
      return result;
    },
  },

  {
    name: "browser_activate_tab",
    title: "Focus a tab",
    description:
      "Bring a tab to the front (also focuses its window) and return its Tab ID. Use this so the user can " +
      "watch what you are doing, or so `tab`-less tool calls target it.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: async (bridge, args) => {
      const { conn, tab } = bridge.registry.resolveTab(args.tab);
      const result = await bridge.sendToTab({ conn, tab }, "activate_tab", {});
      // Record it immediately: the browser's own onActivated event may arrive
      // after the next tool call and would otherwise leave the wrong tab marked.
      conn.activeTabId = tab.tabId;
      for (const t of conn.tabs.values()) t.active = t.tabId === tab.tabId;
      return result;
    },
  },

  {
    name: "browser_navigate",
    title: "Go to a URL",
    description:
      "Load a URL in a tab (default: the active tab). Waits for the page load to finish unless wait:false. " +
      "Relative URLs are not supported; use a full scheme.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        url: S.str("Full URL to load, e.g. https://example.com.", { required: true }),
        wait: S.bool("Wait for load to finish. Default true."),
        timeoutMs: S.int("Load timeout. Default 30000.", { minimum: 500, maximum: 180000 }),
      },
      required: ["url"],
    },
    run: (bridge, args) => forward(bridge, args, "navigate", {}, { timeoutMs: (args.timeoutMs || 30000) + 8000 }),
  },

  {
    name: "browser_back",
    title: "Go back",
    description: "Navigate one step back in the tab's history.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: (bridge, args) => forward(bridge, args, "back"),
  },

  {
    name: "browser_forward",
    title: "Go forward",
    description: "Navigate one step forward in the tab's history.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: (bridge, args) => forward(bridge, args, "forward"),
  },

  {
    name: "browser_reload",
    title: "Reload",
    description: "Reload the tab. byPassCache forces a hard reload.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        byPassCache: S.bool("Hard reload, ignoring the cache."),
        wait: S.bool("Wait for load. Default true."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "reload", {}, { timeoutMs: 45000 }),
  },

  {
    name: "browser_stop",
    title: "Stop loading",
    description: "Stop the page load in progress.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: (bridge, args) => forward(bridge, args, "stop"),
  },

  {
    name: "browser_move_tab",
    title: "Move or pin a tab",
    description: "Move a tab to another window, change its position in the tab strip, or pin/unpin it.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        windowId: S.int("Move the tab to this window."),
        index: S.int("New position in the tab strip.", { minimum: 0 }),
        pinned: S.bool("Pin or unpin the tab."),
        muted: S.bool("Mute or unmute the tab."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "move_tab"),
  },

  {
    name: "browser_duplicate_tab",
    title: "Duplicate a tab",
    description: "Duplicate a tab; the copy gets its own new Tab ID.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: { ...TAB_ARG } },
    run: (bridge, args) => forward(bridge, args, "duplicate_tab"),
  },

  {
    name: "browser_window",
    title: "Manage windows",
    description:
      "Create, close, minimise, maximise, restore or fullscreen a browser window, or list windows with " +
      "their sizes and tab counts.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: S.enum("Operation to perform.", [
          "list",
          "new",
          "close",
          "minimize",
          "maximize",
          "restore",
          "fullscreen",
          "focus",
        ]),
        windowId: S.int("Target window. Defaults to the focused one."),
        url: S.str("Initial URL for a new window."),
        incognito: S.bool("Create an incognito window (needs the incognito permission)."),
        browser: S.str("Browser tag, e.g. \"K7\"."),
      },
    },
    run: (bridge, args) =>
      args.action === "list" || !args.action
        ? forwardBrowser(bridge, args, "window", args)
        : forwardBrowser(bridge, args, "window", args),
  },

  {
    name: "browser_pdf",
    title: "Save as PDF",
    description:
      "Render the page to a PDF and save it to disk, like the print dialog's 'Save as PDF'.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        path: S.str("Where to save, e.g. C:/Users/me/Desktop/page.pdf. Default: the downloads folder."),
        landscape: S.bool("Landscape orientation."),
        printBackground: S.bool("Include background graphics. Default true."),
        scale: S.num("Scale factor 0.1-2. Default 1.", { minimum: 0.1, maximum: 2 }),
      },
    },
    run: (bridge, args) => forward(bridge, args, "pdf", {}, { timeoutMs: 60000 }),
  },

  {
    name: "browser_zoom",
    title: "Zoom",
    description: "Set the page zoom level for a tab (1 = 100%).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        factor: S.num("Zoom factor between 0.25 and 5.", { minimum: 0.25, maximum: 5, required: true }),
      },
      required: ["factor"],
    },
    run: (bridge, args) => forward(bridge, args, "zoom"),
  },
];
