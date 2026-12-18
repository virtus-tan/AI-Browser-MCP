/**
 * Pairing token + persisted paths for the bridge.
 *
 * The token is generated once and stored in <project>/.run/token.txt. The user
 * pastes it into the extension options page. Any WebSocket client that does not
 * present it during the handshake is rejected before it can issue commands.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)); // <project>/server/lib
export const ROOT = resolve(HERE, "..", ".."); // <project>
export const RUN_DIR = join(ROOT, ".run");
export const TOKEN_FILE = join(RUN_DIR, "token.txt");
export const LOG_FILE = join(RUN_DIR, "bridge.log");

function ensureRunDir() {
  if (!existsSync(RUN_DIR)) mkdirSync(RUN_DIR, { recursive: true });
}

let cachedToken = null;

/**
 * Read the pairing token.
 *
 * Always re-reads the file: the token can be rotated while a bridge is running
 * (by `--rotate-token` or by hand), and a stale cached value would make the
 * bridge reject the token the file advertises.
 */
export function getToken() {
  ensureRunDir();
  if (existsSync(TOKEN_FILE)) {
    const existing = readFileSync(TOKEN_FILE, "utf8").trim();
    if (existing.length >= 16) {
      cachedToken = existing;
      return existing;
    }
  }
  cachedToken = randomBytes(18).toString("base64url");
  writeFileSync(TOKEN_FILE, cachedToken + "\n", "utf8");
  return cachedToken;
}

export function rotateToken() {
  ensureRunDir();
  cachedToken = randomBytes(18).toString("base64url");
  writeFileSync(TOKEN_FILE, cachedToken + "\n", "utf8");
  return cachedToken;
}

export function appendLog(line) {
  try {
    ensureRunDir();
    writeFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, { flag: "a" });
  } catch {
    /* logging must never break the bridge */
  }
}
