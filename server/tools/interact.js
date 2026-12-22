/** Interaction tools: what a human does with mouse and keyboard. */

import { S, TAB_ARG, forward, forwardBrowser } from "./shared.js";

const TARGET = {
  ref: S.str("Element ref from browser_snapshot, e.g. \"e12\"."),
  selector: S.str("CSS selector for the element."),
  text: S.str("Visible text of the element to target."),
  xpath: S.str("XPath for the element."),
  index: S.int("When several elements match, pick this one (0-based). Default 0.", { minimum: 0 }),
};

export const interactTools = [
  {
    name: "browser_click",
    title: "Click",
    description:
      "Click an element. Target it with ref (from browser_snapshot), selector, text or xpath. " +
      "The click is dispatched through the Chrome DevTools Protocol when available, so it is a real trusted " +
      "click at the element's centre; otherwise it falls back to a synthetic DOM click. " +
      "Handles right/middle click and double click.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        ...TARGET,
        button: S.enum("Mouse button. Default left.", ["left", "right", "middle"]),
        clickCount: S.int("1 = single, 2 = double, 3 = triple. Default 1.", { minimum: 1, maximum: 3 }),
        modifiers: S.arr("Held keys, e.g. [\"Shift\"] or [\"Control\",\"Alt\"].", {
          type: "string",
          enum: ["Alt", "Control", "Meta", "Shift"],
        }),
        force: S.bool("Click even if the element is covered or zero-sized."),
        frame: S.int("Frame index from browser_frames."),
        scrollIntoView: S.bool("Scroll the element into view first. Default true."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "click"),
  },

  {
    name: "browser_type",
    title: "Type text",
    description:
      "Focus an element and type text into it, character by character (real key events under CDP, so " +
      "autocomplete, input masks and JS listeners all fire). Set clear first to empty the field. " +
      "Set submit to press Enter afterwards. Works on inputs, textareas, contenteditable and rich editors.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        ...TARGET,
        text: S.str("Text to type.", { required: true }),
        clear: S.bool("Clear the field first. Default true."),
        submit: S.bool("Press Enter after typing."),
        delayMs: S.int("Delay between keystrokes. Default 12.", { minimum: 0, maximum: 1000 }),
        frame: S.int("Frame index from browser_frames."),
      },
      required: ["text"],
    },
    run: (bridge, args) => forward(bridge, args, "type"),
  },

  {
    name: "browser_press_key",
    title: "Press a key",
    description:
      "Press a key or key combination on the page, e.g. \"Enter\", \"Tab\", \"Escape\", \"ArrowDown\", " +
      "\"Control+A\", \"Meta+Shift+T\". Targets the focused element unless a target is given.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        key: S.str("Key name or combination, e.g. \"Control+A\".", { required: true }),
        ...TARGET,
        times: S.int("Repeat count. Default 1.", { minimum: 1, maximum: 100 }),
      },
      required: ["key"],
    },
    run: (bridge, args) => forward(bridge, args, "press_key"),
  },

  {
    name: "browser_hover",
    title: "Hover",
    description:
      "Move the mouse over an element, triggering CSS :hover, mouseover/mouseenter and any JS that depends " +
      "on them (dropdown menus, tooltips).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        ...TARGET,
        frame: S.int("Frame index from browser_frames."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "hover"),
  },

  {
    name: "browser_scroll",
    title: "Scroll",
    description:
      "Scroll the page or a scrollable element. Use deltaY (positive = down), a target element to scroll " +
      "into view, or to:\"top\"|\"bottom\". Scroll events fire like a real wheel.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        deltaY: S.num("Pixels to scroll vertically. Negative scrolls up."),
        deltaX: S.num("Pixels to scroll horizontally."),
        to: S.enum("Scroll to an absolute edge.", ["top", "bottom", "left", "right"]),
        ...TARGET,
        behavior: S.enum("Scroll smoothness. Default instant.", ["instant", "smooth"]),
        frame: S.int("Frame index from browser_frames."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "scroll"),
  },

  {
    name: "browser_select_option",
    title: "Select dropdown option",
    description:
      "Choose an option in a <select> element by value, visible label, or index. Fires the change/input " +
      "events that frameworks listen for.",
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
        ...TARGET,
        value: S.str("Option value attribute."),
        label: S.str("Option visible text."),
        optionIndex: S.int("Option index, 0-based.", { minimum: 0 }),
        values: S.arr("Select several values (multi-select).", { type: "string" }),
        frame: S.int("Frame index from browser_frames."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "select_option"),
  },

  {
    name: "browser_set_checked",
    title: "Check or uncheck",
    description: "Tick or untick a checkbox, or select a radio button, firing the proper events.",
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
        ...TARGET,
        checked: S.bool("Desired state. Default true."),
        frame: S.int("Frame index from browser_frames."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "set_checked"),
  },

  {
    name: "browser_drag",
    title: "Drag and drop",
    description:
      "Drag from a source element to a target element (or to explicit coordinates). Works with HTML5 " +
      "drag-and-drop and with pointer-based drag libraries.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        ...TARGET,
        toRef: S.str("Destination element ref."),
        toSelector: S.str("Destination CSS selector."),
        toX: S.num("Destination X in viewport pixels."),
        toY: S.num("Destination Y in viewport pixels."),
        steps: S.int("Intermediate mouse moves. Default 12.", { minimum: 1, maximum: 200 }),
      },
    },
    run: (bridge, args) => forward(bridge, args, "drag"),
  },

  {
    name: "browser_upload_file",
    title: "Upload a file",
    description:
      "Set files on an <input type=file> without opening a picker dialog. Paths must exist on the machine " +
      "running the browser and be readable by the extension's file access grant.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        ...TARGET,
        files: S.arr("Absolute file paths to attach.", { type: "string" }, { required: true }),
        frame: S.int("Frame index from browser_frames."),
      },
      required: ["files"],
    },
    run: (bridge, args) => forward(bridge, args, "upload_file"),
  },

  {
    name: "browser_dialog",
    title: "Handle alert/confirm/prompt",
    description:
      "Accept or dismiss a native JavaScript dialog (alert, confirm, prompt, beforeunload). " +
      "Call with no action to just report the pending dialog. If you do not handle a dialog it blocks the page.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        action: S.enum("What to do with the dialog.", ["accept", "dismiss", "info"]),
        promptText: S.str("Text to enter when the dialog is a prompt()."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "dialog"),
  },

  {
    name: "browser_clipboard",
    title: "Clipboard",
    description:
      "Read the clipboard, or write text to it, or send a real Ctrl+C / Ctrl+V to the page. " +
      "Read requires the user to grant clipboard-read; write requires user activation in some browsers.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TAB_ARG,
        action: S.enum("Operation to perform.", ["read", "write", "copy", "paste"], { required: true }),
        text: S.str("Text for the write action."),
      },
      required: ["action"],
    },
    run: (bridge, args) => forward(bridge, args, "clipboard"),
  },

  {
    name: "browser_highlight",
    title: "Highlight an element",
    description:
      "Draw a visible outline around an element for a couple of seconds so the user can see exactly what " +
      "you are about to act on. Purely visual, no side effects.",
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
        ...TARGET,
        durationMs: S.int("How long to keep it visible. Default 1500.", { minimum: 100, maximum: 15000 }),
        color: S.str("CSS colour. Default magenta."),
      },
    },
    run: (bridge, args) => forward(bridge, args, "highlight"),
  },

  {
    name: "browser_downloads",
    title: "Downloads",
    description:
      "List files downloaded during this session, or wait for the next download to finish and return its path.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: S.enum("list or wait.", ["list", "wait"]),
        timeoutMs: S.int("How long to wait for a new download. Default 30000.", {
          minimum: 500,
          maximum: 300000,
        }),
      },
    },
    run: (bridge, args) =>
      forwardBrowser(bridge, args, "downloads", {}, { timeoutMs: (args.timeoutMs || 30000) + 5000 }),
  },
];
