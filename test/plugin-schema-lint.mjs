/**
 * Converts the opencode plugin's tool args (zod) into JSON Schema and lints it.
 *
 * The user reports a 400 only when the plugin is active, so the plugin's own
 * tool definitions get the same scrutiny as the MCP ones. An empty `args: {}`
 * becomes {"type":"object","properties":{}} which strict validators reject.
 *
 *   node test/plugin-schema-lint.mjs
 *
 * Override the locations when your setup differs:
 *   BROWSER_MCP_PLUGIN        path to the installed browser-mcp.mjs plugin
 *   OPENCODE_CONFIG_DIR       defaults to ~/.config/opencode
 */

import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OPENCODE_DIR = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode");
const PLUGIN = process.env.BROWSER_MCP_PLUGIN || join(OPENCODE_DIR, "plugins", "browser-mcp.mjs");

const client = { app: { log: async () => {} } };

const mod = await import(pathToFileURL(PLUGIN).href);
const hooks = await mod.BrowserMcp({ client, directory: ROOT, worktree: ROOT });

const zmod = await import(pathToFileURL(join(OPENCODE_DIR, "node_modules", "zod", "index.js")).href);
const z = zmod.z ?? zmod.default?.z ?? zmod.default;

let problems = 0;
function report(name, msg) {
  problems++;
  console.log(`  PROBLEM  ${name}`);
  console.log(`           ${msg}`);
}

function zodToJson(schema) {
  // Minimal converter covering what the plugin uses.
  if (!schema || typeof schema !== "object") return null;

  const def = schema._def || schema.def;
  const typeName = def?.typeName || def?.type;
  if (!typeName) return null;

  const isOptional = def?.typeName === "ZodOptional" || def?.type === "optional";
  const inner = isOptional ? zodToJson(def.innerType || def.inner) : null;
  if (isOptional) return { ...inner, __optional: true };

  switch (typeName) {
    case "ZodString":
    case "string":
      return { type: "string", description: schema.description };
    case "ZodBoolean":
    case "boolean":
      return { type: "boolean", description: schema.description };
    case "ZodNumber":
    case "number":
      return { type: "number", description: schema.description };
    case "ZodObject":
    case "object": {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape || {};
      const properties = {};
      const required = [];
      for (const [k, v] of Object.entries(shape)) {
        const converted = zodToJson(v);
        const opt = converted?.__optional;
        if (converted) delete converted.__optional;
        properties[k] = converted || {};
        if (!opt) required.push(k);
      }
      return { type: "object", properties, ...(required.length ? { required } : {}) };
    }
    default:
      return { type: "unknown", __raw: typeName };
  }
}

console.log("\n=== opencode plugin tool schema lint ===\n");

for (const [name, def] of Object.entries(hooks.tool || {})) {
  const args = def.args || {};
  const keys = Object.keys(args);

  console.log(`  ${name}`);
  console.log(`    args: ${keys.length ? keys.join(", ") : "(none)"}`);

  // Build the schema the way the SDK will.
  const schema = zodToJson(z.object(args));

  if (!keys.length) {
    report(
      name,
      `args is {} -> the wire schema becomes {"type":"object","properties":{}}. ` +
        `Several OpenAI-compatible relays and Gemini reject an object schema with no properties.`,
    );
  }

  // Look for anything unusual.
  if (schema && schema.properties) {
    for (const [k, v] of Object.entries(schema.properties)) {
      if (v.type === "unknown") report(name, `property "${k}" has unsupported type ${v.__raw}`);
      if (v.type === undefined) report(name, `property "${k}" has no type`);
    }
  }

  // Print what goes on the wire.
  console.log(`    wire: ${JSON.stringify(schema)}`);
  console.log("");
}

console.log(`${Object.keys(hooks.tool || {}).length} plugin tools checked, ${problems} problem(s)\n`);
process.exit(problems === 0 ? 0 : 1);
