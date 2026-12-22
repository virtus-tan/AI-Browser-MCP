# Browser MCP — Tool Reference

48 tools. Every tab-scoped tool accepts an optional `tab` (a Tab ID like `K7-A1B2`); omit
it to act on the focused tab. Only tabs switched on as **This tab is active** in the
extension popup have a Tab ID — all other tabs are hidden from the AI and blocked. If the
focused tab is not active, omitting `tab` is refused rather than falling back to another
tab. Results are compact JSON; screenshots come back as real images.

`R` = read-only · `D` = destructive. Every tool also declares the four MCP annotation
hints — `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` — as
explicit booleans so hosts can warn before invoking.

---

## Tab & browser

| Tool | | What it does |
|---|---|---|
| `browser_tabs` | R | Every tab in every browser with its Tab ID, window, title, URL, active state |
| `browser_info` | R | Bridge status, connected browsers, tab counts, CDP attach state |

`browser_tabs` accepts `browser` (e.g. `"K7"`) and `includeChromePages`.

---

## Observation — seeing what a human sees

| Tool | | What it does |
|---|---|---|
| `browser_snapshot` | R | Accessibility/DOM tree with refs `[e12]` for every interactive element |
| `browser_screenshot` | R | PNG of the viewport, the full page, or one element |
| `browser_get_text` | R | Visible text, collapsed to readable lines |
| `browser_get_html` | R | Raw `outerHTML` of the page or one element |
| `browser_query` | R | Find elements by CSS selector, XPath, text or ARIA role |
| `browser_find` | R | Search the page for a string, like Ctrl+F |
| `browser_eval` | D | Run JavaScript in the page and return the result |
| `browser_console` | R | Captured console messages (log/info/warn/error) |
| `browser_network` | R | Captured requests: method, URL, status, size, duration |
| `browser_wait_for` | R | Block until a selector/text/load state appears |
| `browser_frames` | R | List iframes with indices for the `frame` argument |
| `browser_page_info` | R | Title, URL, ready state, viewport, scroll, document size |

**Element targets.** `browser_click`, `browser_type`, `browser_hover`, `browser_scroll`,
`browser_select_option`, `browser_set_checked`, `browser_highlight` and
`browser_upload_file` all accept the same target arguments:

| Arg | Meaning |
|---|---|
| `ref` | `"e12"` — from `browser_snapshot` or `browser_query`. Most reliable. |
| `selector` | CSS selector |
| `text` | Visible text of the element |
| `xpath` | XPath expression |
| `index` | Which match to use, 0-based (default 0) |

Prefer `ref`: it survives DOM churn better than a selector and cannot accidentally match
a different element.

---

## Interaction — what a human does with mouse and keyboard

| Tool | | What it does |
|---|---|---|
| `browser_click` | | Left/right/middle, double/triple click, with modifiers |
| `browser_type` | | Type text; `clear` first, `submit` to press Enter |
| `browser_press_key` | | `Enter`, `Tab`, `Escape`, `Control+A`, `Meta+Shift+T`, … |
| `browser_hover` | | Trigger `:hover`, dropdowns, tooltips |
| `browser_scroll` | | Wheel by pixels, or jump to top/bottom, or to an element |
| `browser_select_option` | | Choose a `<select>` option by value, label or index |
| `browser_set_checked` | | Tick/untick a checkbox, select a radio |
| `browser_drag` | | Drag from one element to another |
| `browser_upload_file` | | Set files on `<input type=file>` without a picker dialog |
| `browser_dialog` | | Accept/dismiss alert, confirm, prompt |
| `browser_clipboard` | | Read, write, or send Ctrl+C / Ctrl+V |
| `browser_highlight` | R | Outline an element so the user can see the target |
| `browser_downloads` | R | List downloads, or wait for the next one to finish |

**Click details.** With CDP, the click is a real trusted mouse event at the element's
centre. If the element is covered, the result reports `covered: true` and names the
element on top, instead of silently clicking nothing.

**Typing details.** Real key events fire one character at a time, so `input`, `keydown`,
`keyup`, autocomplete, input masks and framework listeners all behave normally.
`clear` uses the native value setter, so React/Vue controlled inputs notice the change.

---

## Navigation & windows

| Tool | | What it does |
|---|---|---|
| `browser_new_tab` | | Open a tab, return its new Tab ID |
| `browser_close_tab` | D | Close a tab |
| `browser_activate_tab` | | Focus a tab (and its window) |
| `browser_navigate` | | Load a URL, waiting for the load to finish |
| `browser_back` / `browser_forward` | | History navigation |
| `browser_reload` | | Reload, optionally bypassing cache |
| `browser_stop` | | Stop an in-progress load |
| `browser_move_tab` | | Move to another window, reorder, pin, mute |
| `browser_duplicate_tab` | | Duplicate; the copy gets its own Tab ID |
| `browser_window` | D | list / new / close / minimize / maximize / restore / fullscreen / focus |
| `browser_pdf` | | Render the page to a PDF file |
| `browser_zoom` | | Set page zoom (1 = 100%) |

---

## Site data

| Tool | | What it does |
|---|---|---|
| `browser_cookies` | D | get / set / delete / clear cookies for the tab's site |
| `browser_storage` | D | localStorage, sessionStorage, IndexedDB database list |
| `browser_permissions` | D | get / grant / reset camera, mic, geolocation, notifications… |
| `browser_history` | D | search / recent / clear browsing history |
| `browser_bookmarks` | | tree / search / add |

`browser_storage` uses the native setters, so values written are visible to the page
exactly as if it had written them itself.

---

## Emulation

| Tool | | What it does |
|---|---|---|
| `browser_emulate` | | Mobile viewport, user agent, timezone, locale, geolocation, colour scheme, reduced motion, network throttling |
| `browser_set_headers` | D | Extra HTTP headers on every request |

```jsonc
// pretend to be an iPhone in Jakarta on slow 3G
{ "tab": "K7-A1B2", "width": 390, "height": 844, "mobile": true,
  "deviceScaleFactor": 3, "timezone": "Asia/Jakarta", "locale": "id-ID",
  "network": "slow3g" }

{ "tab": "K7-A1B2", "reset": true }   // undo everything
```

Reload after changing the user agent for it to take effect on the page.

> **Viewport note.** With `mobile: true`, Chrome honours the page's
> `<meta name="viewport">`. If a page has none, Chrome falls back to a 980 px layout
> viewport and scales it, so `innerWidth` will not equal the width you asked for. That
> is correct browser behaviour. Pass `mobile: false` to force exact CSS pixels.

---

## Engine control

| Tool | | What it does |
|---|---|---|
| `browser_attach` | | Force the CDP engine on or off for one tab |

---

## Typical sequences

**Answer "what do I have open on ID X?"**

```
browser_activate_tab { tab: "K7-A1B2" }
browser_page_info    { tab: "K7-A1B2" }
browser_get_text     { tab: "K7-A1B2", maxChars: 2000 }
browser_screenshot   { tab: "K7-A1B2" }
```

**Fill and submit a form**

```
browser_snapshot      { tab }                      → find refs
browser_type          { tab, ref: "e4", text: "me@example.com", clear: true }
browser_type          { tab, ref: "e6", text: "hunter2", clear: true }
browser_select_option { tab, ref: "e8", label: "Indonesia" }
browser_set_checked   { tab, ref: "e10", checked: true }
browser_click         { tab, ref: "e12" }           → submit
browser_wait_for      { tab, text: "Welcome", timeoutMs: 10000 }
```

**Debug a page**

```
browser_network { tab, resourceType: "fetch", limit: 50 }
browser_network { tab, bodyOf: "/api/login" }        → response body
browser_console { tab, level: "error" }
browser_eval    { tab, expression: "document.cookie" }
```

**Wait properly instead of sleeping**

```
browser_wait_for { tab, selector: ".results", timeoutMs: 15000 }
browser_wait_for { tab, text: "3 results" }
browser_wait_for { tab, state: "networkidle" }
```
