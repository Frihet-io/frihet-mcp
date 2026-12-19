/**
 * Canonical registration path shared by the stdio server, remote Worker, and
 * generated public-surface contract. Transport/auth setup stays with each host;
 * the exposed MCP operations/resources/prompts are composed here exactly once.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import { READ_STAMP } from "./demo-fixtures.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "./client-interface.js";
import {
  applyPublicCapabilityTruth,
  buildLocalDiscoveryCapability,
  CAPABILITY_META_KEY,
} from "./capability-truth.js";
import { installContextEconomyToolsList } from "./context-economy.js";
import { applyEffectPolicy } from "./effect-policy.js";
import { applyFiscalAliases } from "./fiscal-aliases.js";
import { applyClaudeCandidateProfile, CLAUDE_CANDIDATE_TOOLS, CLAUDE_GROUP_METADATA } from "./claude-profile.js";
import { applyGoogleProfile, GOOGLE_CANDIDATE_TOOLS } from "./google-profile.js";
import { applyMuseProfile, MUSE_CANDIDATE_TOOLS } from "./muse-profile.js";
import {
  applyOpenAIProfile,
  applyOpenAIReviewProfiles,
} from "./openai-profile.js";
import { registerOpenAI103CandidateTools } from "./openai-103/openai-expansion-103.js";
import { registerOpenAI105CandidateTools } from "./openai-105/openai-expansion-105.js";
import { registerAllPrompts } from "./prompts/register-all.js";
import { measureRuntimeStageSync } from "./metrics.js";
import { redactPolicyOutput } from "./redaction.js";
import { registerAllResources } from "./resources/register-all.js";
import { registerMcpApps } from "./mcp-apps/register.js";
import { applyToolExposureProfile } from "./tool-exposure.js";
import { registerAllTools } from "./tools/register-all.js";

export interface McpSurfaceComposition {
  readonly openaiMode: boolean;
  readonly openaiCandidateV7?: boolean;
  readonly openaiCandidateV8?: boolean;
  readonly groupedMode: boolean;
  readonly includeDynamicResources: boolean;
  readonly claudeMode?: boolean;
  readonly claudeCandidateNext?: boolean;
  readonly googleMode?: boolean;
  readonly museMode?: boolean;
  readonly demoMode?: boolean;
  readonly mcpAppsMode?: boolean;
}

export function localMcpSurfaceComposition(
  openaiMode: boolean,
  groupedMode: boolean,
  claudeMode = false,
  googleMode = false,
  museMode = false,
  extra?: {
    readonly claudeCandidateNext?: boolean;
    readonly mcpAppsMode?: boolean;
    readonly openaiCandidateV7?: boolean;
    readonly openaiCandidateV8?: boolean;
  },
): McpSurfaceComposition {
  return {
    openaiMode,
    ...(extra?.openaiCandidateV7 ? { openaiCandidateV7: true } : {}),
    ...(extra?.openaiCandidateV8 ? { openaiCandidateV8: true } : {}),
    groupedMode,
    includeDynamicResources: true,
    claudeMode,
    ...(extra?.claudeCandidateNext ? { claudeCandidateNext: true } : {}),
    ...(extra?.mcpAppsMode ? { mcpAppsMode: true } : {}),
    googleMode,
    museMode,
  };
}

export function remoteMcpSurfaceComposition(
  openaiMode: boolean,
  groupedMode: boolean,
  claudeMode = false,
  googleMode = false,
  museMode = false,
  extra?: {
    readonly claudeCandidateNext?: boolean;
    readonly mcpAppsMode?: boolean;
    readonly openaiCandidateV7?: boolean;
    readonly openaiCandidateV8?: boolean;
  },
): McpSurfaceComposition {
  return {
    openaiMode,
    ...(extra?.openaiCandidateV7 ? { openaiCandidateV7: true } : {}),
    ...(extra?.openaiCandidateV8 ? { openaiCandidateV8: true } : {}),
    groupedMode,
    includeDynamicResources: false,
    claudeMode,
    ...(extra?.claudeCandidateNext ? { claudeCandidateNext: true } : {}),
    ...(extra?.mcpAppsMode ? { mcpAppsMode: true } : {}),
    googleMode,
    museMode,
  };
}

/**
 * As the client checks it: zod drops the keys that a closed schema does not know, and the JSON schema refuses them.
 * ponytail: zod, not the JSON schema validator of the client, so a schema that changes or refines its values can lose data
 * that the client would accept. No error of ours has such data.
 */
function matchesSchema(schema: unknown, data: unknown): boolean {
  if (!schema) return true;
  const parsed = (schema instanceof z.ZodType ? schema : z.object(schema as z.ZodRawShape)).safeParse(data);
  const sorted = (value: unknown) => JSON.stringify(value, (_key, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x);
  return parsed.success && sorted(parsed.data) === sorted(data);
}

const isPageSchema = (schema: unknown): schema is z.ZodObject =>
  schema instanceof z.ZodObject && ["data", "total", "limit", "offset"].every((key) => key in schema.shape);

/**
 * The client keeps `truncated: true` in any page (#409), but the schema of a page is closed and does not have it, so the
 * official MCP client would refuse the whole answer. This removes the field and writes nothing. A page whose schema declares
 * `truncated` itself keeps it: that is global_search, whose own tool writes the notice in its text. The text says it only where
 * a notice of partial-scan.ts was added before: search_invoices, list_clients, list_products and list_vendors add it, and
 * so do the Claude and OpenAI profiles in the text that they write themselves. In the general profile no other tool with
 * such a page adds it, among them list_properties and list_menu_items, which also search text: the API does not send the
 * flag for them.
 */
function withoutInternalFlag(schema: unknown, result: CallToolResult): CallToolResult {
  if (result?.structuredContent?.truncated !== true || !isPageSchema(schema) || "truncated" in schema.shape) return result;
  const { truncated: _truncated, ...structuredContent } = result.structuredContent;
  return { ...result, structuredContent };
}

/**
 * Output privacy boundary shared by EVERY profile (default stdio, remote full
 * host, and the reviewed profiles, which add their own stricter redaction).
 * Installed before every other registerTool/registerResource wrapper this
 * composition adds, so it wraps outermost: it runs last on every result, after
 * demo stamping, grouped exposure and profile projection, right before the SDK
 * validates and sends it. Hosts must not wrap these methods before calling
 * registerMcpSurface (stdio index.ts and the remote Worker do not).
 */
function installOutputPolicyBoundary(server: McpServer, outermost = false): void {
  const registerTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, handler: (...args: unknown[]) => unknown) =>
    registerTool(name, config as Parameters<typeof registerTool>[1], (async (...args: unknown[]) => {
      const rawResult = await handler(...args);
      const redacted = measureRuntimeStageSync("policy_redaction", name, () => redactPolicyOutput(rawResult)) as CallToolResult;
      // Only outermost: the profiles write the notice of a partial search from the flag.
      const result = outermost ? withoutInternalFlag((config as { outputSchema?: unknown }).outputSchema, redacted) : redacted;
      // The official TypeScript client checks `structuredContent` against the output schema in errors too, and throws the
      // whole answer away when it does not match: the agent lost the text that said what was wrong. Only outermost: the
      // Claude profile writes the text of an error from this data.
      if (!outermost || result?.isError !== true || result.structuredContent === undefined
        || matchesSchema((config as { outputSchema?: unknown }).outputSchema, result.structuredContent)) return result;
      const { structuredContent: _data, ...error } = result;
      return error;
    }) as Parameters<typeof registerTool>[2])) as typeof server.registerTool;

  const registerResource = server.registerResource.bind(server) as (...args: unknown[]) => unknown;
  server.registerResource = ((...args: unknown[]) => {
    const read = args[args.length - 1];
    if (typeof read !== "function") return registerResource(...args);
    return registerResource(...args.slice(0, -1), async (...readArgs: unknown[]) =>
      redactPolicyOutput(await (read as (...a: unknown[]) => unknown)(...readArgs)));
  }) as typeof server.registerResource;
}

export function registerMcpSurface(
  server: McpServer,
  client: IFrihetClient,
  options: McpSurfaceComposition,
): void {
  const activeModes = [options.openaiMode, options.claudeMode, options.googleMode, options.museMode].filter(Boolean).length;
  if (activeModes > 1) {
    throw new Error("FRIHET_OPENAI_MODE, FRIHET_CLAUDE_MODE, FRIHET_GOOGLE_MODE, and FRIHET_MUSE_MODE are mutually exclusive");
  }
  if (options.mcpAppsMode && activeModes > 0) {
    throw new Error("FRIHET_MCP_APPS cannot be combined with reviewed/restricted connector profiles");
  }
  if (options.openaiCandidateV7 && !options.openaiMode) {
    throw new Error("FRIHET_OPENAI_CANDIDATE_V7 requires FRIHET_OPENAI_MODE=true");
  }
  if (options.openaiCandidateV7 && options.groupedMode) {
    throw new Error("FRIHET_OPENAI_CANDIDATE_V7 cannot be combined with grouped tool mode");
  }
  if (options.openaiCandidateV8 && !options.openaiMode) {
    throw new Error("FRIHET_OPENAI_CANDIDATE_V8 requires FRIHET_OPENAI_MODE=true");
  }
  if (options.openaiCandidateV8 && options.groupedMode) {
    throw new Error("FRIHET_OPENAI_CANDIDATE_V8 cannot be combined with grouped tool mode");
  }
  if (!options.openaiMode && !options.claudeMode && !options.googleMode && !options.museMode) {
    // General surfaces only: reviewed profiles keep their frozen descriptors.
    installContextEconomyToolsList(server);
  }
  installOutputPolicyBoundary(server, true);
  if (options.claudeMode) {
    // Directory reads annotations.title. Install before grouped discovery eagerly
    // registers its meta-tools, and clone annotations to preserve shared hints.
    const registerTool = server.registerTool.bind(server);
    server.registerTool = (name, config, handler) => registerTool(name, {
      ...config,
      annotations: { ...config.annotations, title: config.title },
    }, handler);
  }
  let clientIsDemo = false;
  try {
    clientIsDemo =
      (client as { isDemoClient?: unknown } | undefined)?.isDemoClient === true ||
      (client as { constructor?: { name?: string } } | undefined)?.constructor?.name === "DemoFrihetClient";
  } catch {
    clientIsDemo = false;
  }
  const isDemoMode = options.demoMode === true || clientIsDemo;
  if (isDemoMode) {
    // Install closest to the SDK so profile projection/redaction runs first.
    // Only trusted server/client configuration enables this boundary; neither
    // input arguments nor response metadata can switch a live server to demo.
    const registerTool = server.registerTool.bind(server);
    server.registerTool = (name, config, handler) => {
      const schema = config.outputSchema;
      if (!isPageSchema(schema)) {
        return registerTool(name, config, handler);
      }
      return registerTool(name, {
        ...config,
        outputSchema: schema.extend({
          _demo: z.literal(true),
          _demoNotice: z.literal(READ_STAMP._demoNotice),
        }),
      }, (async (args: unknown, extra: unknown) => {
        const result = await (handler as (args: unknown, extra: unknown) => Promise<CallToolResult>)(args, extra);
        if (result.isError || !result.structuredContent) return result;
        const structuredContent = { ...result.structuredContent, ...READ_STAMP };
        return {
          ...result,
          structuredContent,
          // JSON mirrors structuredContent for hosts that only read text.
          // Keep existing summaries/hints too; no warning is silently dropped.
          content: [{ type: "text" as const, text: JSON.stringify(structuredContent, null, 2) }, ...result.content],
        };
      }) as Parameters<typeof registerTool>[2]);
    };
  }
  if (options.groupedMode) {
    if (options.openaiMode) {
      applyOpenAIReviewProfiles(server);
    } else {
      applyToolExposureProfile(server, {
        ...(options.claudeMode ? {
          allowlist: CLAUDE_CANDIDATE_TOOLS,
          groupMetadata: CLAUDE_GROUP_METADATA,
          describeToolExample: "list_invoices",
        } : {}),
        capabilityTruth: {
          metaKey: CAPABILITY_META_KEY,
          localDiscovery: buildLocalDiscoveryCapability,
        },
        demoMode: isDemoMode,
      });
    }
  } else if (options.openaiMode) {
    applyOpenAIProfile(
      server,
      options.openaiCandidateV8
        ? { candidateVersion: "v8", client }
        : options.openaiCandidateV7
          ? { candidateVersion: "v7" }
          : undefined,
    );
  }

  if (!options.openaiMode && !options.googleMode && !options.museMode) {
    applyPublicCapabilityTruth(server);
  }

  if (options.claudeMode) {
    applyClaudeCandidateProfile(server);
  } else if (options.googleMode) {
    applyGoogleProfile(server);
  } else if (options.museMode) {
    applyMuseProfile(server);
  }

  // Profile wrappers above may delete withheld keys in place. Apply the same
  // policy again closest to the handlers, while those keys still exist, so
  // their copies in free-text fields and text blocks are scrubbed too.
  installOutputPolicyBoundary(server);
  // Last wrapper installed = first to see each tool: guarded tools gain/verify
  // their `confirm` interlock before discovery or profiles read the schema. The
  // reviewed OpenAI and preview.5 Claude descriptors stay frozen unless
  // `claudeCandidateNext: true` unlocks the next (#333) Claude candidate.
  if (!options.openaiMode && (!options.claudeMode || options.claudeCandidateNext === true)) {
    applyEffectPolicy(server);
  }
  registerAllTools(server, client);
  if (options.openaiMode && (options.openaiCandidateV7 || options.openaiCandidateV8)) {
    registerOpenAI103CandidateTools(server, client);
  }
  if (options.openaiMode && options.openaiCandidateV8) {
    registerOpenAI105CandidateTools(server, client);
    registerMcpApps(server, client, {
      excludeSurfaces: new Set(["reconciliation-review"]),
    });
  }
  applyFiscalAliases(server);
  if (options.mcpAppsMode) {
    registerMcpApps(server, client);
  }
  registerAllResources(server, options.includeDynamicResources ? client : undefined);
  registerAllPrompts(server);
}
