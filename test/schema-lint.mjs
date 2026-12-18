/**
 * Lints every MCP tool schema against strict JSON Schema rules.
 *
 * OpenAI-compatible endpoints and Gemini reject requests whose tool schemas use
 * non-standard keywords - typically with a bare 400. This catches the mistakes
 * that are easy to make when hand-writing schemas:
 *
 *   - `required: true` as a BOOLEAN inside a property (must be an array on the parent)
 *   - type "object" with no `properties`
 *   - empty `properties: {}`
 *   - unknown keywords the model APIs do not understand
 *   - required[] naming a property that does not exist
 */

import { ALL_TOOLS } from "../server/tools/index.js";

const ALLOWED = new Set([
  "type",
  "description",
  "properties",
  "required",
  "items",
  "enum",
  "default",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "additionalProperties",
  "anyOf",
  "oneOf",
  "format",
  "title",
  "nullable",
]);

let problems = 0;

function report(tool, path, msg) {
  problems++;
  console.log(`  PROBLEM  ${tool}${path ? ` -> ${path}` : ""}`);
  console.log(`           ${msg}`);
}

function walk(tool, schema, path, isProperty) {
  if (!schema || typeof schema !== "object") return;

  for (const key of Object.keys(schema)) {
    if (!ALLOWED.has(key)) {
      report(tool, path, `unknown keyword "${key}" (value: ${JSON.stringify(schema[key])})`);
    }
  }

  // The classic mistake: `required` as a boolean on a property.
  if (isProperty && key_in(schema, "required")) {
    report(
      tool,
      path,
      `"required": ${JSON.stringify(schema.required)} on a PROPERTY. ` +
        `JSON Schema wants required: [names] on the parent object, not a boolean here.`,
    );
  }

  const t = schema.type;

  if (t === "object") {
    const hasProps = schema.properties && Object.keys(schema.properties).length > 0;
    const hasAdditional = schema.additionalProperties !== undefined;

    if (!hasProps && !hasAdditional) {
      report(
        tool,
        path,
        `type "object" with neither "properties" nor "additionalProperties" (strict validators reject this)`,
      );
    } else if (hasProps) {
      for (const [name, sub] of Object.entries(schema.properties)) {
        walk(tool, sub, path ? `${path}.${name}` : name, true);
      }
    }

    // required[] must reference real properties, and hold strings.
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required)) {
        report(tool, path, `"required" must be an ARRAY of property names, got ${JSON.stringify(schema.required)}`);
      } else {
        for (const name of schema.required) {
          if (typeof name !== "string") {
            report(tool, path, `"required" contains a non-string: ${JSON.stringify(name)}`);
          } else if (!schema.properties?.[name]) {
            report(tool, path, `"required" names "${name}" which is not in properties`);
          }
        }
      }
    }
  }

  if (t === "array") {
    if (!schema.items) {
      report(tool, path, `type "array" without "items"`);
    } else {
      walk(tool, schema.items, `${path}[]`, false);
    }
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      report(tool, path, `"enum" must be a non-empty array`);
    } else if (schema.enum.some((v) => typeof v !== "string")) {
      // String enums are the only kind handled reliably across providers.
      const nonStrings = schema.enum.filter((v) => typeof v !== "string");
      report(tool, path, `"enum" has non-string values: ${JSON.stringify(nonStrings)}`);
    }
  }

  if (t === undefined) {
    report(tool, path, `schema has no "type"`);
  }
}

function key_in(obj, k) {
  return Object.prototype.hasOwnProperty.call(obj, k);
}

console.log("\n=== MCP tool schema lint ===\n");

for (const tool of ALL_TOOLS) {
  const schema = tool.inputSchema;
  if (!schema) {
    report(tool.name, "", "no inputSchema");
    continue;
  }
  if (schema.type !== "object") {
    report(tool.name, "", `root type must be "object", got ${JSON.stringify(schema.type)}`);
  }
  walk(tool.name, schema, "", false);
}

console.log(`\n${ALL_TOOLS.length} tools checked, ${problems} problem(s)\n`);
process.exit(problems === 0 ? 0 : 1);
