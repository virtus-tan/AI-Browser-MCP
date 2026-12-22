/**
 * Tool registry.
 *
 * Every tool is a plain object:
 *   { name, title, description, inputSchema, readOnly?, destructive?, run(bridge, args) }
 *
 * `run` either answers from the registry (tab bookkeeping) or forwards the call
 * to the extension, which owns the actual page access.
 */

import { S } from "./shared.js";
import { observeTools } from "./observe.js";
import { interactTools } from "./interact.js";
import { navTools } from "./nav.js";
import { envTools } from "./environment.js";

export { S, TAB_ARG, forward, forwardBrowser, pickBrowser } from "./shared.js";

/* ------------------------------------------------------------ tab listing */

const tabsTool = {
  name: "browser_tabs",
  title: "List browser tabs",
  description:
    "List every open tab in every connected browser, with its Tab ID (format TAG-REF, e.g. K7-A1B2), " +
    "window, title, URL and whether it is active. Use this first whenever you need to know which Tab ID " +
    "to operate on. This is the equivalent of the user looking at their tab bar.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      browser: S.str('Only list tabs from this browser tag, e.g. "K7".'),
      includeChromePages: S.bool("Include chrome:// and extension pages. Default false."),
    },
  },
  run: async (bridge, args) => {
    const all = bridge.registry.listAll();
    const browsers = bridge.registry.all().map((c) => c.describe());

    let tabs = all;
    if (args.browser) {
      const want = String(args.browser).toUpperCase();
      tabs = tabs.filter((t) => t.browser.toUpperCase() === want);
    }

    // Internal pages are still listed when they are all you have: an empty
    // result is far more confusing than a chrome:// url.
    if (!args.includeChromePages) {
      const userTabs = tabs.filter((t) => !/^(chrome|edge|about|devtools|chrome-extension|chrome-untrusted):/i.test(t.url || ""));
      if (userTabs.length) tabs = userTabs;
    }

    if (!tabs.length) {
      return {
        summary: browsers.length
          ? 'No tabs are active for AI. Open the extension popup and switch on "This tab is active" for the tab you want to share.'
          : "No browser connected. Open the Browser MCP extension popup to connect.",
        browsers,
        tabs: [],
      };
    }

    const lines = [];
    let currentBrowser = null;
    let currentWindow = null;
    for (const t of tabs) {
      if (t.browser !== currentBrowser) {
        currentBrowser = t.browser;
        currentWindow = null;
        lines.push(`Browser ${t.browser}`);
      }
      if (t.windowId !== currentWindow) {
        currentWindow = t.windowId;
        lines.push(`  Window ${t.windowId}`);
      }
      const marks = [t.active ? "ACTIVE" : "", t.pinned ? "pinned" : "", t.audible ? "audio" : "", t.cdp ? "cdp" : ""]
        .filter(Boolean)
        .join(",");
      lines.push(`    ${t.id}  ${marks ? `[${marks}] ` : ""}${t.title || "(untitled)"}`);
      lines.push(`        ${t.url}`);
    }

    return {
      count: tabs.length,
      browsers,
      tabs,
      formatted: lines.join("\n"),
    };
  },
};

const browserInfoTool = {
  name: "browser_info",
  title: "Bridge and browser status",
  description:
    "Report which browsers are connected, how many tabs each has, and whether the DevTools Protocol engine " +
    "(needed for trusted clicks, console and network capture) is attached. Use it to diagnose 'no browser' errors.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: { type: "object", additionalProperties: false },
  run: async (bridge) => ({ ...bridge.info, tabs: bridge.registry.listAll() }),
};

export const ALL_TOOLS = [
  tabsTool,
  browserInfoTool,
  ...observeTools,
  ...interactTools,
  ...navTools,
  ...envTools,
];

const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));

export function getTool(name) {
  return byName.get(name) || null;
}

export function toolListForMcp() {
  return ALL_TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: t.annotations?.readOnlyHint ?? t.readOnly === true,
      destructiveHint: t.annotations?.destructiveHint ?? t.destructive === true,
      idempotentHint: t.annotations?.idempotentHint ?? t.idempotent === true,
      openWorldHint: t.annotations?.openWorldHint ?? t.openWorld === true,
    },
  }));
}
