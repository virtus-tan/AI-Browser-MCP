import { readFileSync } from "node:fs";

const file = process.argv[2];
const s = readFileSync(file, "utf8");

let out = "";
let inStr = false;
let esc = false;
let inLine = false;
let inBlock = false;

for (let i = 0; i < s.length; i++) {
  const c = s[i];
  const n = s[i + 1];

  if (inLine) {
    if (c === "\n") {
      inLine = false;
      out += c;
    }
    continue;
  }
  if (inBlock) {
    if (c === "*" && n === "/") {
      inBlock = false;
      i++;
    }
    continue;
  }
  if (inStr) {
    out += c;
    if (esc) esc = false;
    else if (c === "\\") esc = true;
    else if (c === '"') inStr = false;
    continue;
  }
  if (c === '"') {
    inStr = true;
    out += c;
    continue;
  }
  if (c === "/" && n === "/") {
    inLine = true;
    i++;
    continue;
  }
  if (c === "/" && n === "*") {
    inBlock = true;
    i++;
    continue;
  }
  out += c;
}

// Strip trailing commas, which JSONC allows and JSON does not.
const cleaned = out.replace(/,(\s*[}\]])/g, "$1");

try {
  const j = JSON.parse(cleaned);
  console.log(`VALID: ${file}`);
  console.log("plugins:", JSON.stringify(j.plugin ?? null));
  console.log("mcp servers:", Object.keys(j.mcp ?? {}).join(", ") || "(none)");
} catch (e) {
  console.log(`INVALID: ${file} -> ${e.message}`);
  process.exitCode = 1;
}
