#!/usr/bin/env node
/**
 * Fail-closed OpenAI Connector v7 (1.0.4, 37 tools) -> v8 (1.0.5+, 52 tools)
 * backward-compatibility & upgrade verifier.
 *
 * Usage:
 *   node scripts/verify-openai-v7-to-v8-upgrade.mjs --check
 *   node scripts/verify-openai-v7-to-v8-upgrade.mjs --json
 *   node scripts/verify-openai-v7-to-v8-upgrade.mjs --from <path> --to <path> --check
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FROM_REL = "marketplace/openai-1.0.4/chatgpt-app-submission.json";
const DEFAULT_TO_REL = "marketplace/openai-1.0.5/chatgpt-app-submission.json";

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function listSkillDirs(skillsDir) {
  if (!existsSync(skillsDir)) return [];
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function resolveSkills(submission, submissionPath, fallbackSkillsDir, explicitSkillsDir) {
  if (Array.isArray(submission?.skills)) {
    return submission.skills.map(String).sort();
  }
  if (explicitSkillsDir) {
    return listSkillDirs(explicitSkillsDir);
  }
  const siblingSkillsDir = join(dirname(submissionPath), "skills");
  if (existsSync(siblingSkillsDir)) {
    return listSkillDirs(siblingSkillsDir);
  }
  if (fallbackSkillsDir && existsSync(fallbackSkillsDir)) {
    return listSkillDirs(fallbackSkillsDir);
  }
  return [];
}

function normalizeSchemaTypes(schema) {
  if (!schema || typeof schema !== "object") return null;
  if (typeof schema.type === "string") return new Set([schema.type]);
  if (Array.isArray(schema.type)) return new Set(schema.type.map(String));
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (!branches) return null;
  const collected = new Set();
  for (const branch of branches) {
    const branchTypes = normalizeSchemaTypes(branch);
    if (!branchTypes) return null;
    for (const t of branchTypes) collected.add(t);
  }
  return collected;
}

function describeSchemaType(schema) {
  const types = normalizeSchemaTypes(schema);
  if (!types) return "unknown";
  return [...types].sort().join("|");
}

function isTypeCompatible(fromProp, toProp) {
  if (!fromProp || !toProp || typeof fromProp !== "object" || typeof toProp !== "object") {
    return true;
  }
  const fromTypes = normalizeSchemaTypes(fromProp);
  const toTypes = normalizeSchemaTypes(toProp);
  if (fromTypes && toTypes) {
    for (const t of fromTypes) {
      if (!toTypes.has(t)) return false;
    }
  }
  if (Array.isArray(fromProp.enum)) {
    if (!Array.isArray(toProp.enum)) {
      return true;
    }
    const toEnum = new Set(toProp.enum);
    for (const value of fromProp.enum) {
      if (!toEnum.has(value)) return false;
    }
  } else if (Array.isArray(toProp.enum)) {
    return false;
  }
  if (fromProp.items && toProp.items && !isTypeCompatible(fromProp.items, toProp.items)) {
    return false;
  }
  if (fromProp.properties && toProp.properties && typeof fromProp.properties === "object" && typeof toProp.properties === "object") {
    const fromNestedReq = new Set(Array.isArray(fromProp.required) ? fromProp.required : []);
    const toNestedReq = new Set(Array.isArray(toProp.required) ? toProp.required : []);
    for (const reqField of toNestedReq) {
      if (!fromNestedReq.has(reqField)) return false;
    }
    for (const reqField of fromNestedReq) {
      if (!toNestedReq.has(reqField)) return false;
    }
    for (const [key, nestedFrom] of Object.entries(fromProp.properties)) {
      if (!Object.hasOwn(toProp.properties, key)) return false;
      if (!isTypeCompatible(nestedFrom, toProp.properties[key])) return false;
    }
  }
  return true;
}

async function loadRuntimeOpenAiSchemas(rootDir) {
  const serverCompPath = join(rootDir, "dist/server-composition.js");
  const demoClientPath = join(rootDir, "dist/demo-client.js");
  if (!existsSync(serverCompPath) || !existsSync(demoClientPath)) {
    return null;
  }

  const [{ Client }, { InMemoryTransport }, { McpServer }, serverComp, demoMod] =
    await Promise.all([
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/inMemory.js"),
      import("@modelcontextprotocol/sdk/server/mcp.js"),
      import(pathToFileURL(serverCompPath).href),
      import(pathToFileURL(demoClientPath).href),
    ]);

  async function listProfileTools(extra) {
    const server = new McpServer({ name: "frihet-mcp", version: "0.0.0-verify" });
    serverComp.registerMcpSurface(
      server,
      new demoMod.DemoFrihetClient(),
      serverComp.localMcpSurfaceComposition(true, false, false, false, false, extra),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v7-v8-upgrade-verifier", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    await Promise.all([client.close(), server.close()]);
    return new Map(tools.map((tool) => [tool.name, tool]));
  }

  const [v7Tools, v8Tools] = await Promise.all([
    listProfileTools({ openaiCandidateV7: true }),
    listProfileTools({ openaiCandidateV8: true }),
  ]);

  return { v7Tools, v8Tools };
}

export async function verifyOpenAiV7ToV8Upgrade(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT);
  const defaultFromPath = join(rootDir, DEFAULT_FROM_REL);
  const defaultToPath = join(rootDir, DEFAULT_TO_REL);
  const fromPath = resolve(options.fromPath ?? defaultFromPath);
  const toPath = resolve(options.toPath ?? defaultToPath);

  const fromSub = readJsonFile(fromPath);
  const toSub = readJsonFile(toPath);

  const fromTools = fromSub?.tools ?? {};
  const toTools = toSub?.tools ?? {};
  const fromToolNames = Object.keys(fromTools).sort();
  const toToolNames = Object.keys(toTools).sort();

  const missingTools = fromToolNames.filter((name) => !Object.hasOwn(toTools, name));
  const addedTools = toToolNames.filter((name) => !Object.hasOwn(fromTools, name));

  const runtimeSchemas =
    options.useRuntimeSchemas === false ? null : await loadRuntimeOpenAiSchemas(rootDir);

  const breakingRequiredChanges = [];
  const annotationRegressions = [];
  const schemaMissingTools = [];

  if (options.useRuntimeSchemas !== false && runtimeSchemas === null) {
    schemaMissingTools.push("RUNTIME_BUILD_MISSING");
  }

  for (const name of fromToolNames) {
    if (!Object.hasOwn(toTools, name)) continue;
    const fromTool = fromTools[name] ?? {};
    const toTool = toTools[name] ?? {};

    // 1. Input schema backward compatibility
    const fromSchema =
      fromTool.inputSchema ?? runtimeSchemas?.v7Tools.get(name)?.inputSchema ?? null;
    const toSchema =
      toTool.inputSchema ?? runtimeSchemas?.v8Tools.get(name)?.inputSchema ?? null;

    if (!fromSchema || !toSchema) {
      schemaMissingTools.push(name);
    } else {
      const fromProps = fromSchema.properties ?? {};
      const toProps = toSchema.properties ?? {};
      const fromRequired = new Set(Array.isArray(fromSchema.required) ? fromSchema.required : []);
      const toRequired = new Set(Array.isArray(toSchema.required) ? toSchema.required : []);

      for (const field of toRequired) {
        if (!fromRequired.has(field)) {
          breakingRequiredChanges.push({
            tool: name,
            kind: Object.hasOwn(fromProps, field)
              ? "optional_became_required"
              : "new_required_field",
            field,
          });
        }
      }

      for (const field of fromRequired) {
        if (!toRequired.has(field)) {
          breakingRequiredChanges.push({
            tool: name,
            kind: "required_field_disappeared",
            field,
          });
        } else if (Object.hasOwn(fromProps, field) && !Object.hasOwn(toProps, field)) {
          breakingRequiredChanges.push({
            tool: name,
            kind: "required_property_removed",
            field,
          });
        }
      }

      for (const [field, fromProp] of Object.entries(fromProps)) {
        if (!Object.hasOwn(toProps, field)) {
          breakingRequiredChanges.push({
            tool: name,
            kind: "property_removed",
            field,
          });
          continue;
        }
        const toProp = toProps[field];
        if (!isTypeCompatible(fromProp, toProp)) {
          breakingRequiredChanges.push({
            tool: name,
            kind: "incompatible_type_shift",
            field,
            fromType: describeSchemaType(fromProp),
            toType: describeSchemaType(toProp),
          });
        }
      }
    }

    // 2. Annotation non-regression
    const fromAnn = fromTool.annotations ?? {};
    const toAnn = toTool.annotations ?? {};

    if (fromAnn.readOnlyHint === false && toAnn.readOnlyHint === true) {
      annotationRegressions.push({
        tool: name,
        hint: "readOnlyHint",
        from: false,
        to: true,
        reason: "non-read tool weakened to readOnlyHint=true",
      });
    } else if (fromAnn.readOnlyHint === true && toAnn.readOnlyHint === false) {
      annotationRegressions.push({
        tool: name,
        hint: "readOnlyHint",
        from: true,
        to: false,
        reason: "read-only tool shifted to readOnlyHint=false",
      });
    }

    if (fromAnn.destructiveHint === true && toAnn.destructiveHint === false) {
      annotationRegressions.push({
        tool: name,
        hint: "destructiveHint",
        from: true,
        to: false,
        reason: "destructiveHint weakened from true to false",
      });
    }

    if (fromAnn.openWorldHint === true && toAnn.openWorldHint === false) {
      annotationRegressions.push({
        tool: name,
        hint: "openWorldHint",
        from: true,
        to: false,
        reason: "openWorldHint weakened from true to false",
      });
    }
  }

  // 3. Skills preservation check
  const fromSkills = resolveSkills(
    fromSub,
    fromPath,
    join(rootDir, "marketplace/openai-1.0.4/skills"),
    options.fromSkillsDir,
  );
  const toSkills = resolveSkills(
    toSub,
    toPath,
    join(rootDir, "marketplace/openai-1.0.5/skills"),
    options.toSkillsDir,
  );
  const missingSkills = fromSkills.filter((skill) => !toSkills.includes(skill));
  const addedSkills = toSkills.filter((skill) => !fromSkills.includes(skill));

  // 4. Baseline count guard when evaluating canonical repository submission files
  const baselineErrors = [];
  const isDefaultPair = fromPath === defaultFromPath && toPath === defaultToPath;
  if (isDefaultPair || options.enforceBaselineCounts === true) {
    if (fromToolNames.length !== 37) {
      baselineErrors.push(`Expected 37 tools in 1.0.4 baseline, found ${fromToolNames.length}`);
    }
    if (toToolNames.length !== 52) {
      baselineErrors.push(`Expected 52 tools in 1.0.5+ candidate, found ${toToolNames.length}`);
    }
    if (fromSkills.length !== 4) {
      baselineErrors.push(`Expected 4 skills in 1.0.4 baseline, found ${fromSkills.length}`);
    }
    if (toSkills.length < 4) {
      baselineErrors.push(`Expected at least 4 skills in 1.0.5+ candidate, found ${toSkills.length}`);
    }
  }
  if (fromToolNames.length === 0) {
    baselineErrors.push("Baseline submission defines 0 tools");
  }
  if (toToolNames.length === 0) {
    baselineErrors.push("Candidate submission defines 0 tools");
  }
  if (fromSkills.length === 0) {
    baselineErrors.push("Baseline submission defines 0 workflow skills");
  }
  if (runtimeSchemas !== null) {
    for (const name of fromToolNames) {
      if (!runtimeSchemas.v7Tools.has(name)) {
        baselineErrors.push(`Runtime v7 composition missing submitted tool: ${name}`);
      }
    }
    for (const name of toToolNames) {
      if (!runtimeSchemas.v8Tools.has(name)) {
        baselineErrors.push(`Runtime v8 composition missing submitted tool: ${name}`);
      }
    }
  }
  if (options.useRuntimeSchemas !== false && runtimeSchemas === null) {
    baselineErrors.push(
      "RUNTIME_SCHEMAS_MISSING: dist/server-composition.js or dist/demo-client.js not built (run npm run build first)",
    );
  }
  for (const missingToolSchema of schemaMissingTools) {
    if (missingToolSchema !== "RUNTIME_BUILD_MISSING") {
      baselineErrors.push(`SCHEMA_MISSING: unable to resolve both v7 and v8 schemas for ${missingToolSchema}`);
    }
  }

  const ok =
    missingTools.length === 0 &&
    breakingRequiredChanges.length === 0 &&
    annotationRegressions.length === 0 &&
    missingSkills.length === 0 &&
    baselineErrors.length === 0;

  const summaryLine = ok
    ? `GREEN — OpenAI v7 (1.0.4, ${fromToolNames.length} tools) -> v8 (1.0.5+, ${toToolNames.length} tools) upgrade compatible`
    : `RED — OpenAI v7 (1.0.4, ${fromToolNames.length} tools) -> v8 (1.0.5+, ${toToolNames.length} tools) upgrade incompatible`;

  return {
    ok,
    fromPath,
    toPath,
    fromToolCount: fromToolNames.length,
    toToolCount: toToolNames.length,
    fromSkillsCount: fromSkills.length,
    toSkillsCount: toSkills.length,
    fromSkills,
    toSkills,
    missingTools,
    addedTools,
    breakingRequiredChanges,
    annotationRegressions,
    missingSkills,
    addedSkills,
    baselineErrors,
    runtimeSchemasChecked: runtimeSchemas !== null,
    summaryLine,
  };
}

function parseArgs(argv) {
  let check = false;
  let json = false;
  let fromPath;
  let toPath;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--from") {
      fromPath = argv[++i];
      if (!fromPath) throw new Error("--from requires a path argument");
    } else if (arg === "--to") {
      toPath = argv[++i];
      if (!toPath) throw new Error("--to requires a path argument");
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { check, json, fromPath, toPath };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = await verifyOpenAiV7ToV8Upgrade({
    fromPath: args.fromPath,
    toPath: args.toPath,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (report.ok) {
      console.log(report.summaryLine);
    } else {
      console.error(report.summaryLine);
      if (report.missingTools.length > 0) {
        console.error(`  missingTools: ${report.missingTools.join(", ")}`);
      }
      if (report.breakingRequiredChanges.length > 0) {
        console.error(`  breakingRequiredChanges: ${JSON.stringify(report.breakingRequiredChanges)}`);
      }
      if (report.annotationRegressions.length > 0) {
        console.error(`  annotationRegressions: ${JSON.stringify(report.annotationRegressions)}`);
      }
      if (report.missingSkills.length > 0) {
        console.error(`  missingSkills: ${report.missingSkills.join(", ")}`);
      }
      if (report.baselineErrors.length > 0) {
        console.error(`  baselineErrors: ${report.baselineErrors.join("; ")}`);
      }
    }
  }

  process.exitCode = report.ok ? 0 : 1;
}

const isCliEntrypoint =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url);

if (isCliEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
