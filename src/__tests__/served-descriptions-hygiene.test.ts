/**
 * Text that tools/list serves to a model is public. It must not carry an
 * e-mail address on a real domain (an example in a description reads as an
 * instruction to use it) or a tracker reference such as "(#344)", which means
 * nothing to the model or the user.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { IFrihetClient } from "../client-interface.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
  type McpSurfaceComposition,
} from "../server-composition.js";

const EMAIL = /[a-z0-9._%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})/giu;
const ISSUE_REFERENCE = /\(#\d+\)/u;

/** RFC 2606 reserved names and TLDs, plus the product's own domains. */
export function isAllowedMailDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (/(^|\.)(example\.(com|org|net)|frihet\.(io|com))$/u.test(d)) return true;
  return /\.(example|test|invalid|localhost)$/u.test(d);
}

function stubClient(): IFrihetClient {
  return new Proxy({}, { get: () => async () => ({ data: [], total: 0, limit: 10, offset: 0 }) }) as IFrihetClient;
}

const SURFACES: ReadonlyArray<readonly [string, McpSurfaceComposition]> = [
  ["local full", localMcpSurfaceComposition(false, false)],
  ["local grouped", localMcpSurfaceComposition(false, true)],
  ["remote grouped", remoteMcpSurfaceComposition(false, true)],
  ["openai", remoteMcpSurfaceComposition(true, false)],
  ["openai candidate 7", remoteMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true })],
  ["openai candidate 8", remoteMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true })],
  ["claude", remoteMcpSurfaceComposition(false, false, true)],
  ["claude next", remoteMcpSurfaceComposition(false, false, true, false, false, { claudeCandidateNext: true })],
  ["google", remoteMcpSurfaceComposition(false, false, false, true)],
  ["muse", remoteMcpSurfaceComposition(false, false, false, false, true)],
  ["apps", localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true })],
  ["openai grouped", remoteMcpSurfaceComposition(true, true)],
  ["claude grouped", remoteMcpSurfaceComposition(false, true, true)],
  ["claude next grouped", remoteMcpSurfaceComposition(false, true, true, false, false, { claudeCandidateNext: true })],
  ["google grouped", remoteMcpSurfaceComposition(false, true, false, true)],
  ["muse grouped", remoteMcpSurfaceComposition(false, true, false, false, true)],
];


async function servedText(composition: McpSurfaceComposition, catalogue: readonly string[]): Promise<Array<[string, string]>> {
  const server = new McpServer({ name: "hygiene", version: "1.0.0" });
  registerMcpSurface(server, stubClient(), composition);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hygiene-client", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const served: Array<[string, string]> = tools.map((tool) => [tool.name, JSON.stringify(tool)]);
    if (tools.some((tool) => tool.name === "describe_tool")) {
      for (const name of catalogue) {
        const described = await client.callTool({ name: "describe_tool", arguments: { name } });
        served.push([`describe_tool(${name})`, JSON.stringify(described)]);
      }
    }
    return served;
  } finally {
    await client.close();
    await server.close();
  }
}

describe("served tool text", () => {
  test("the domain check accepts reserved and product domains only", () => {
    for (const ok of ["example.com", "example.org", "example.net", "acme.example", "acme.example.com", "office.example.com", "frihet.io", "mail.frihet.com"]) {
      assert.equal(isAllowedMailDomain(ok), true, ok);
    }
    for (const bad of ["acme.com", "office.com", "supplier.com", "empresa.com", "notexample.com", "example.com.evil.io", "example.comx.io"]) {
      assert.equal(isAllowedMailDomain(bad), false, bad);
    }
  });

  for (const [label, composition] of SURFACES) {
    test(`${label}: no e-mail on a real domain and no issue number in text served by tools/list or describe_tool`, async () => {
      const catalogue = (await servedText(localMcpSurfaceComposition(false, false), []))
        .map(([name]) => name);
      const served = await servedText(composition, catalogue);
      assert.ok(served.length > 0, `${label} serves no tools`);
      const offenders: string[] = [];
      for (const [name, text] of served) {
        for (const match of text.matchAll(EMAIL)) {
          if (!isAllowedMailDomain(match[1])) offenders.push(`${name}: ${match[0]}`);
        }
        if (ISSUE_REFERENCE.test(text)) offenders.push(`${name}: issue number`);
      }
      assert.deepEqual(offenders, []);
    });
  }
});
