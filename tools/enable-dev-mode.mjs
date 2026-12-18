/**
 * Enables Developer Mode in a Chromium profile.
 *
 * Since Chrome/Edge 130+, an unpacked extension is loaded but left DISABLED
 * unless the profile has Developer Mode turned on. Launching with
 * --load-extension is not enough on its own. This flips the flag in the
 * profile's Preferences file so the next launch has the extension active.
 *
 * Used by launch-browser.cmd and by the live test.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @param {string} profileDir  the --user-data-dir folder
 * @returns {{patched:boolean, reason:string}}
 */
export function enableDeveloperMode(profileDir) {
  const prefsPath = join(profileDir, "Default", "Preferences");

  if (!existsSync(prefsPath)) {
    return { patched: false, reason: "profile has not been created yet (launch once, then re-run)" };
  }

  let prefs;
  try {
    // Chromium writes this file without a BOM, but other tools may add one.
    const raw = readFileSync(prefsPath, "utf8").replace(/^\uFEFF/, "");
    prefs = JSON.parse(raw);
  } catch (err) {
    return { patched: false, reason: `could not parse Preferences: ${err.message}` };
  }

  prefs.extensions ??= {};
  prefs.extensions.ui ??= {};

  if (prefs.extensions.ui.developer_mode === true) {
    return { patched: false, reason: "already enabled" };
  }

  prefs.extensions.ui.developer_mode = true;

  try {
    writeFileSync(prefsPath, JSON.stringify(prefs), "utf8");
    return { patched: true, reason: "developer mode enabled" };
  } catch (err) {
    return { patched: false, reason: `write failed: ${err.message}` };
  }
}

// CLI use: node tools/enable-dev-mode.mjs <profileDir>
if (process.argv[1] && process.argv[1].endsWith("enable-dev-mode.mjs")) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node tools/enable-dev-mode.mjs <profileDir>");
    process.exit(1);
  }
  const res = enableDeveloperMode(dir);
  console.log(`${res.patched ? "OK" : "SKIP"}: ${res.reason}`);
}
