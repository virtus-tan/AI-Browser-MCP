/** Environment tools: cookies, storage, emulation, permissions. */

import { S, TAB_ARG, forward, forwardBrowser, stringMap } from "./shared.js";

export const envTools = [
  {
    name: "browser_cookies",
    title: "Cookies",
    description:
      "Read, set or delete cookies for the tab's site. Equivalent to the DevTools Application > Cookies panel.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        action: S.enum("Operation to perform.", ["get", "set", "delete", "clear"], { required: true }),
        name: S.str("Cookie name (get/set/delete)."),
        value: S.str("Cookie value (set)."),
        domain: S.str("Cookie domain. Defaults to the tab's hostname."),
        path: S.str("Cookie path. Default \"/\"."),
        secure: S.bool("Set the Secure flag."),
        httpOnly: S.bool("Set the HttpOnly flag."),
        sameSite: S.enum("SameSite policy.", ["no_restriction", "lax", "strict"]),
        expirationDate: S.num("Unix timestamp in seconds. Omit for a session cookie."),
      },
      required: ["action"],
    },
    run: (bridge, args) => forward(bridge, args, "cookies"),
  },

  {
    name: "browser_storage",
    title: "Web storage",
    description:
      "Read, write or clear localStorage, sessionStorage or IndexedDB keys for the tab's origin. " +
      "This is where most sites keep auth tokens and app state.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        action: S.enum("Operation to perform.", ["get", "set", "remove", "clear", "keys"], { required: true }),
        area: S.enum("Which storage area. Default local.", ["local", "session", "indexeddb"]),
        key: S.str("Storage key (get/set/remove)."),
        value: S.str("Value to store (set). Non-strings are JSON-encoded."),
        filter: S.str("Only return keys containing this substring."),
      },
      required: ["action"],
    },
    run: (bridge, args) => forward(bridge, args, "storage"),
  },

  {
    name: "browser_emulate",
    title: "Emulate a device",
    description:
      "Pretend to be another device or environment: mobile viewport and touch, user agent, timezone, " +
      "locale, geolocation, colour scheme, reduced motion, network throttling. Pass reset:true to undo. " +
      "Reload after changing the user agent for it to take effect on the page.",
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
        reset: S.bool("Clear all emulation overrides."),
        width: S.int("Viewport width in CSS pixels.", { minimum: 100, maximum: 10000 }),
        height: S.int("Viewport height in CSS pixels.", { minimum: 100, maximum: 10000 }),
        deviceScaleFactor: S.num("Device pixel ratio, e.g. 3 for a phone.", { minimum: 0.1, maximum: 10 }),
        mobile: S.bool("Enable mobile mode (touch + viewport meta handling)."),
        userAgent: S.str("User agent string to send."),
        timezone: S.str("IANA timezone, e.g. \"Asia/Jakarta\"."),
        locale: S.str("Locale, e.g. \"id-ID\"."),
        latitude: S.num("Geolocation latitude.", { minimum: -90, maximum: 90 }),
        longitude: S.num("Geolocation longitude.", { minimum: -180, maximum: 180 }),
        accuracy: S.num("Geolocation accuracy in metres.", { minimum: 1 }),
        colorScheme: S.enum("Preferred colour scheme.", ["light", "dark", "no-preference"]),
        reducedMotion: S.enum("Reduced motion preference.", ["reduce", "no-preference"]),
        network: S.enum("Network throttling profile.", [
          "online",
          "offline",
          "slow3g",
          "fast3g",
          "4g",
          "wifi",
        ]),
      },
    },
    run: (bridge, args) => forward(bridge, args, "emulate"),
  },

  {
    name: "browser_set_headers",
    title: "Custom request headers",
    description:
      "Add, replace or remove extra HTTP headers sent by the tab on every request (auth tokens, " +
      "X-Requested-With, test flags). Pass reset:true to clear them.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        headers: stringMap("Header name -> value. Use null to remove a header."),
        reset: S.bool("Remove all overrides."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "set_headers"),
  },

  {
    name: "browser_attach",
    title: "Attach or detach the CDP engine",
    description:
      "Force the DevTools Protocol engine on or off for a tab. CDP gives trusted input, console and network " +
      "capture, full-page screenshots and PDF export, but shows the 'debugging this browser' bar and cannot " +
      "coexist with an open DevTools window on the same tab.",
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
        attached: S.bool("true attaches, false detaches. Default true."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "attach"),
  },

  {
    name: "browser_permissions",
    title: "Site permissions",
    description:
      "Grant or reset camera, microphone, geolocation, notifications, clipboard and similar permissions " +
      "for the tab's origin, so pages stop blocking on permission prompts.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        action: S.enum("Operation to perform.", ["get", "grant", "reset"], { required: true }),
        permissions: S.arr(
          "Permission names, e.g. [\"geolocation\",\"notifications\"].",
          { type: "string" },
        ),
      },
      required: ["action"],
    },
    run: (bridge, args) => forward(bridge, args, "permissions"),
  },

  {
    name: "browser_history",
    title: "Browsing history",
    description:
      "Search or clear the browser's history, and list recently closed tabs/sessions. Requires the history " +
      "permission.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: S.enum("Operation to perform.", ["search", "recent", "clear"], { required: true }),
        query: S.str("Search text. Empty returns the most recent entries."),
        limit: S.int("Maximum entries. Default 25.", { minimum: 1, maximum: 500 }),
        startTime: S.num("Only entries after this epoch-ms timestamp."),
        endTime: S.num("Only entries before this epoch-ms timestamp."),
        browser: S.str("Browser tag, e.g. \"K7\"."),
      },
      required: ["action"],
    },
    run: (bridge, args) => forwardBrowser(bridge, args, "history", args),
  },

  {
    name: "browser_bookmarks",
    title: "Bookmarks",
    description: "List the bookmark tree, or add a bookmark.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: S.enum("Operation to perform.", ["tree", "search", "add"], { required: true }),
        query: S.str("Search text for the search action."),
        title: S.str("Bookmark title (add)."),
        url: S.str("Bookmark URL (add)."),
        parentId: S.str("Parent folder id (add). Defaults to the bookmarks bar."),
        browser: S.str("Browser tag, e.g. \"K7\"."),
      },
      required: ["action"],
    },
    run: (bridge, args) => forwardBrowser(bridge, args, "bookmarks", args),
  },
];
