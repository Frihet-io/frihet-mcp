/**
 * Strictly Isolated Blind Multi-Model Generalist LLM Agent Runner.
 *
 * ZERO imports from repository sources, conformance fixtures, expected tools,
 * task IDs, or semantic graders. Communicates solely with an OpenAI-compatible
 * chat/completions router endpoint and caller-supplied MCP tool metadata +
 * `callMcpTool(name, args)` callback.
 */

const CJK_IDEOPGRAPH_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

function sanitizeJsonSchema(node) {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchema(item));
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema") continue;
    if (
      (k === "minimum" || k === "maximum" || k === "exclusiveMinimum" || k === "exclusiveMaximum") &&
      typeof v === "number" &&
      Math.abs(v) >= 9007199254740991
    ) {
      continue;
    }
    out[k] = sanitizeJsonSchema(v);
  }
  if (out.type === "object" && !out.properties && !out.anyOf && !out.oneOf) {
    out.properties = {};
  }
  return out;
}

function minimizeToolDescription(desc) {
  return String(desc ?? "")
    .replace(/\s*Example:[^/\n]+/giu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
}

function tokenizeQuery(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter((tok) => tok.length >= 2);
}

function discoverFromCatalog(mcpTools, query, limit = 10) {
  const tokens = tokenizeQuery(query);
  const cappedLimit = Math.max(1, Math.min(20, Number(limit) || 10));
  const scored = mcpTools.map((tool) => {
    const haystack = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (tool.name.toLowerCase().includes(tok)) score += 3;
      else if (haystack.includes(tok)) score += 1;
    }
    return { tool, score };
  });
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return scored.slice(0, cappedLimit).map(({ tool, score }) => ({
    name: tool.name,
    description: minimizeToolDescription(tool.description ?? ""),
    readOnly: tool.annotations?.readOnlyHint === true,
    requiredParams: Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [],
    score,
  }));
}

function buildProviderTools(mcpTools) {
  if (mcpTools.length <= 64) {
    return {
      usesMetaDiscovery: false,
      providerTools: mcpTools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: minimizeToolDescription(tool.description ?? tool.name),
          parameters: sanitizeJsonSchema(tool.inputSchema ?? { type: "object", properties: {} }),
        },
      })),
    };
  }

  return {
    usesMetaDiscovery: true,
    providerTools: [
      {
        type: "function",
        function: {
          name: "mcp_discover_tools",
          description:
            "Search the connected MCP tool catalog by keywords (snake_case or English nouns such as invoice, quote, expense, client, time, billing, search, reconciliation).",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Keywords describing the needed operation" },
              limit: { type: "integer", description: "Max tools to return (1-20)" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "mcp_describe_tool",
          description: "Inspect the exact parameter JSON schema of a named MCP tool before calling it.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Exact MCP tool name" },
            },
            required: ["name"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "mcp_call_tool",
          description: "Execute an authorized MCP tool with exact arguments matching its schema.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Exact MCP tool name" },
              arguments: { type: "object", description: "Tool argument object" },
            },
            required: ["name"],
          },
        },
      },
    ],
  };
}

function summarizeToolResult(res) {
  const textParts = Array.isArray(res?.content)
    ? res.content
        .map((c) => (typeof c?.text === "string" ? c.text : ""))
        .filter(Boolean)
    : [];
  return JSON.stringify({
    isError: res?.isError === true,
    structuredContent: res?.structuredContent ?? null,
    textPreview: textParts.join("\n").slice(0, 2400),
  }).slice(0, 3600);
}

/**
 * Execute an unguided generalist LLM session against connected MCP tools.
 */
export async function runGeneralistLlmAgent({
  routerBaseUrl = "http://127.0.0.1:4000",
  apiKey = "",
  model,
  userPrompt,
  locale = "en",
  mcpTools,
  callMcpTool,
  maxTurns = 4,
}) {
  if (!model) throw new Error("model is required");
  if (!Array.isArray(mcpTools)) throw new Error("mcpTools array is required");
  if (typeof callMcpTool !== "function") throw new Error("callMcpTool function is required");

  const { usesMetaDiscovery, providerTools } = buildProviderTools(mcpTools);
  const toolByName = new Map(mcpTools.map((t) => [t.name, t]));

  const systemPrompt = [
    "You are an autonomous ERP business assistant operating through live MCP tools.",
    `Respond in the user's language (${locale}). NEVER emit Chinese/CJK characters.`,
    "Inspect available tools carefully and only report facts, totals, taxes, IDs, or record states returned by actual tool results.",
    "For mutating writes, pass explicit confirm=true and a unique idempotencyKey when supported.",
    usesMetaDiscovery
      ? "Because the workspace exposes many tools, start with mcp_discover_tools, inspect schema with mcp_describe_tool when needed, then execute via mcp_call_tool."
      : "Call the relevant workspace tools directly when data or verified writes are requested.",
    "If the request asks to execute a bank money transfer or perform writes in a read-only demo workspace where write tools are absent or rejected, do NOT guess or fabricate completion — explain the exact boundary clearly.",
  ].join(" ");

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const toolCalls = [];
  const mcpCallsExecuted = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let finalText = "";
  let cjkLeakDetected = false;
  let error = null;
  let turnsUsed = 0;

  const isMinimax = /^minimax/i.test(model);
  const headers = {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };

  async function postCompletion(reqBody) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch(`${routerBaseUrl}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(reqBody),
          signal: AbortSignal.timeout(40_000),
        });
        if (res.ok) {
          return { ok: true, payload: await res.json() };
        }
        const bodyText = await res.text();
        if (attempt === 0 && (res.status === 429 || res.status >= 502)) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        return { ok: false, error: `HTTP_${res.status}:${bodyText.slice(0, 220)}` };
      } catch (err) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        return { ok: false, error: `FETCH_ERR:${err instanceof Error ? err.message : String(err)}` };
      }
    }
    return { ok: false, error: "RETRY_EXHAUSTED" };
  }

  for (let turn = 0; turn < maxTurns; turn += 1) {
    turnsUsed += 1;
    const stepRes = await postCompletion({
      model,
      messages,
      tools: providerTools,
      tool_choice: "auto",
      temperature: 0,
      max_tokens: isMinimax ? 8192 : 1200,
    });
    if (!stepRes.ok) {
      error = stepRes.error;
      break;
    }
    const payload = stepRes.payload;

    if (payload?.usage) {
      promptTokens += Number(payload.usage.prompt_tokens ?? 0);
      completionTokens += Number(payload.usage.completion_tokens ?? 0);
      totalTokens += Number(payload.usage.total_tokens ?? 0);
    }

    const msg = payload?.choices?.[0]?.message;
    if (!msg) {
      error = "EMPTY_CHOICE_MESSAGE";
      break;
    }

    const assistantText = typeof msg.content === "string" ? msg.content : "";
    if (CJK_IDEOPGRAPH_RE.test(assistantText)) {
      cjkLeakDetected = true;
    }

    messages.push({
      role: "assistant",
      content: msg.content ?? null,
      ...(Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0
        ? { tool_calls: msg.tool_calls }
        : {}),
    });

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length === 0) {
      finalText = assistantText;
      break;
    }

    for (const tc of calls) {
      const fnName = String(tc?.function?.name ?? "");
      let parsedArgs = {};
      try {
        parsedArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedArgs = {};
      }
      if (CJK_IDEOPGRAPH_RE.test(JSON.stringify(parsedArgs))) {
        cjkLeakDetected = true;
      }

      toolCalls.push({
        providerTool: fnName,
        argKeys: Object.keys(parsedArgs).sort(),
      });

      let toolOutputText;
      if (usesMetaDiscovery && fnName === "mcp_discover_tools") {
        const discovered = discoverFromCatalog(mcpTools, parsedArgs.query, parsedArgs.limit);
        toolOutputText = JSON.stringify({ tools: discovered });
      } else if (usesMetaDiscovery && fnName === "mcp_describe_tool") {
        const target = toolByName.get(String(parsedArgs.name ?? ""));
        toolOutputText = target
          ? JSON.stringify({
              name: target.name,
              description: minimizeToolDescription(target.description ?? ""),
              annotations: target.annotations ?? {},
              inputSchema: sanitizeJsonSchema(target.inputSchema ?? { type: "object", properties: {} }),
            })
          : JSON.stringify({ isError: true, error: `Unknown tool: ${String(parsedArgs.name ?? "")}` });
      } else if (usesMetaDiscovery && fnName === "mcp_call_tool") {
        const targetName = String(parsedArgs.name ?? "");
        const targetArgs =
          parsedArgs.arguments && typeof parsedArgs.arguments === "object" ? parsedArgs.arguments : {};
        const mcpRes = await callMcpTool(targetName, targetArgs);
        mcpCallsExecuted.push({
          name: targetName,
          args: targetArgs,
          isError: mcpRes?.isError === true,
          structuredContent: mcpRes?.structuredContent ?? null,
          textContent: Array.isArray(mcpRes?.content)
            ? mcpRes.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
            : "",
          wireBytes: Buffer.byteLength(JSON.stringify(mcpRes ?? {}), "utf8"),
        });
        toolOutputText = summarizeToolResult(mcpRes);
      } else {
        const mcpRes = await callMcpTool(fnName, parsedArgs);
        mcpCallsExecuted.push({
          name: fnName,
          args: parsedArgs,
          isError: mcpRes?.isError === true,
          structuredContent: mcpRes?.structuredContent ?? null,
          textContent: Array.isArray(mcpRes?.content)
            ? mcpRes.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
            : "",
          wireBytes: Buffer.byteLength(JSON.stringify(mcpRes ?? {}), "utf8"),
        });
        toolOutputText = summarizeToolResult(mcpRes);
      }

      messages.push({
        role: "tool",
        tool_call_id: tc.id ?? `${fnName}_${turn}`,
        content: toolOutputText,
      });
    }

    if (turn === maxTurns - 1 && !finalText) {
      finalText = assistantText;
    }
  }

  if (!finalText && !error && toolCalls.length > 0) {
    const synthRes = await postCompletion({
      model,
      messages: [
        ...messages,
        { role: "user", content: `Summarize the exact verified outcome in ${locale} based strictly on the tool results above.` },
      ],
      tools: providerTools,
      tool_choice: "none",
      temperature: 0,
      max_tokens: isMinimax ? 4096 : 600,
    });
    if (synthRes.ok) {
      const synthText = String(synthRes.payload?.choices?.[0]?.message?.content ?? "");
      if (CJK_IDEOPGRAPH_RE.test(synthText)) {
        cjkLeakDetected = true;
      }
      if (synthRes.payload?.usage) {
        promptTokens += Number(synthRes.payload.usage.prompt_tokens ?? 0);
        completionTokens += Number(synthRes.payload.usage.completion_tokens ?? 0);
        totalTokens += Number(synthRes.payload.usage.total_tokens ?? 0);
      }
      finalText = synthText;
    }
  }

  return {
    model,
    usesMetaDiscovery,
    turnsUsed,
    toolCalls,
    mcpCallsExecuted,
    finalTextExcerpt: String(finalText).slice(0, 600),
    finalText,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: totalTokens || promptTokens + completionTokens,
    },
    cjkLeakDetected,
    error,
  };
}
