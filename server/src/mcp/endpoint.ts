// The MCP endpoint, POST /mcp: the only part of the server that loads the official SDK (@modelcontextprotocol/server).
// The SDK speaks the protocol, in both of its eras (2026-07-28, each request on its own; and 2025-11-25 with its
// handshake, served without sessions); everything else is Fontego's: who calls (a bearer credential, as for the API),
// which tools they see (tools.ts) and what running one does (call.ts, through the router).

import { CLIENT_INFO_META_KEY, createMcpHandler, INVALID_PARAMS, ProtocolError, Server, type CallToolResult, type Tool as McpTool } from "@modelcontextprotocol/server";
import type { Context } from "../context.ts";
import { betaOn } from "../beta.ts";
import { conversationsOn } from "../conversations/operations.ts";
import { VERSION } from "../config.ts";
import { ApiError } from "../errors.ts";
import { agentOf, type Api } from "../http/router.ts";
import type { ServerHandle } from "../http/operation.ts";
import type { Operation } from "../http/operation.ts";
import { API_HEADERS, json } from "../http/respond.ts";
import { bearerToken, type Principal } from "../identity.ts";
import { callTool, errorResult } from "./call.ts";
import { instructions } from "./instructions.ts";
import { challenge, MCP_PATH, PROTECTED_RESOURCE_PATHS, protectedResourceMetadata } from "./resource.ts";
import { toolCatalog, visibleTools } from "./tools.ts";

export interface Mcp {
  /** POST /mcp (and the 405 the SDK gives GET and DELETE) */
  fetch(req: Request, server?: ServerHandle): Promise<Response>;
  /** The MCP's own /.well-known documents, or null for any other path */
  wellKnown(req: Request): Response | null;
}

/** Who a request to /mcp is, as the SDK carries it to the tools (its authInfo, which it passes through untouched). */
interface Who {
  me: Principal;
  agent: string | null;
  /** The server, as the operations see it, for this very /mcp request (its timeout, its address) */
  server?: ServerHandle;
}

/** A server handle whose requests are the outer /mcp request: what an operation lifts or asks about is that one. */
const boundTo = (outer: Request, server: ServerHandle | undefined): ServerHandle | undefined =>
  server && {
    timeout: (_req, seconds) => server.timeout?.(outer, seconds),
    requestIP: () => server.requestIP?.(outer) ?? null,
  };

/** Agents as they name themselves in their handshake, and the label the CLI gives each (cli/src/agents.ts). */
const AGENTS: Array<[RegExp, string]> = [
  [/claude[ _-]?code/i, "claude-code"],
  [/codex/i, "codex"],
  [/copilot/i, "copilot"],
  [/opencode/i, "opencode"],
  [/cursor/i, "cursor"],
  [/gemini/i, "gemini"],
  [/claude/i, "claude"],
];

/** The label for the agent a client says it is (clientInfo.name): a known one's, or its own name made into a label. */
export function agentLabel(name: unknown): string | null {
  if (typeof name !== "string" || !name.trim()) return null;
  const known = AGENTS.find(([re]) => re.test(name));
  if (known) return known[1];
  const label = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return /^[a-z0-9][a-z0-9-]*$/.test(label) ? label : null;
}

const withHeaders = (res: Response, headers: Record<string, string>) => {
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  return res;
};

export function createMcp(ctx: Context, api: Api, operations: Operation[]): Mcp {
  const catalog = toolCatalog(operations);
  const origin = new URL(ctx.config.publicUrl).origin;
  /** What `{$url}` is in a command's text, as the CLI has it: the instance's address */
  const publicUrl = ctx.config.publicUrl.replace(/\/+$/, "");

  const serverFor = (who: Who): Server => {
    const name = ctx.settings.displayName();
    const server = new Server({ name: "fontego", title: name, version: VERSION }, { capabilities: { tools: {} }, instructions: instructions(name, { conversations: conversationsOn(ctx) }) });
    server.setRequestHandler("tools/list", async () => ({ tools: visibleTools(catalog, who.me, ctx.workspaces, (f) => betaOn(ctx, f)).map((t) => t.definition as McpTool) }));
    server.setRequestHandler("tools/call", async (request, hctx) => {
      const tool = catalog.get(request.params.name);
      if (!tool) throw new ProtocolError(INVALID_PARAMS, `There is no tool "${request.params.name}". tools/list gives the ones you can use.`);
      // The agent: the header the person's config sends, else (2026-07-28) the client's name on this very request; and
      // a connected app that names itself nowhere is an agent all the same, under its name (or "mcp"), so what it
      // writes never reads as its person's own
      const envelope = (hctx.mcpReq as { envelope?: Record<string, { name?: unknown } | undefined> }).envelope;
      const credential = who.me.credential;
      const agent = who.agent ?? agentLabel(envelope?.[CLIENT_INFO_META_KEY]?.name) ?? (credential.type === "app" ? (agentLabel(credential.label) ?? "mcp") : null);
      let result;
      try {
        result = await callTool(api, tool, request.params.arguments ?? {}, { me: who.me, client: "mcp", agent, server: who.server }, origin, { url: publicUrl });
      } catch (e) {
        console.error(`mcp ${tool.name}: ${(e as Error).stack ?? e}`);
        result = errorResult({ code: "internal", message: "Unexpected server error." });
      }
      return server.projectCallToolResult(result as CallToolResult, undefined);
    });
    return server;
  };

  const handler = createMcpHandler((rc) => serverFor(rc.authInfo!.extra as unknown as Who), {
    legacy: "stateless",
    // A whole file goes in one call (write), as JSON: up to twice its size, as Bun.serve allows.
    maxRequestBodySize: Math.max(ctx.config.policy.maxFileBytes * 2, 4 * 1024 * 1024),
  });

  /** Not signed in, or with something that doesn't work: where to get access, and the API's error. */
  const unauthorized = (sent: boolean, error?: ApiError) => {
    const e =
      error ??
      new ApiError(
        401,
        "unauthenticated",
        sent ? "That credential doesn't work here (it ended, was revoked, or isn't one)." : "The MCP needs a credential: Authorization: Bearer ….",
        "On a computer signed in with fontego login, fontego mcp add connects your agents with your session. Otherwise make a token (fontego account tokens create) and send Authorization: Bearer <token>.",
      );
    return json(e.body(), 401, { ...API_HEADERS, "www-authenticate": challenge(ctx.config, ctx.authorization, sent) });
  };

  return {
    async fetch(req, server) {
      // A browser page of another site (DNS rebinding) must not reach it; agents send no Origin.
      const from = req.headers.get("origin");
      if (from !== null && from !== origin) {
        return json({ jsonrpc: "2.0", error: { code: -32600, message: `Requests from ${from} aren't accepted here.` }, id: null }, 403, API_HEADERS);
      }
      // Only a bearer credential: the web app's cookie isn't for other clients.
      const bearer = bearerToken(req);
      let me: Principal | null = null;
      let failed: ApiError | null = null;
      if (bearer) {
        try {
          me = await ctx.identity.authenticate(req);
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
          failed = e;
        }
      }
      // Without a credential that works, a call counts in the budget per address, as the API's: a made-up one too
      if (!me) {
        const wait = api.anonymousWait(req, server);
        if (wait > 0) {
          return json(new ApiError(429, "too_many_requests", `Too many requests from this address. Try again in ${Math.ceil(wait / 1000)} seconds.`).body(), 429, API_HEADERS);
        }
        if (failed && failed.status !== 401) return json(failed.body(), failed.status, API_HEADERS);
        return unauthorized(!!bearer, failed ?? undefined);
      }
      const who: Who = { me, agent: agentOf(req), server: boundTo(req, server) };
      const res = await handler.fetch(req, { authInfo: { token: bearer!, clientId: me.credential.type, scopes: [], extra: who as never } });
      return withHeaders(res, API_HEADERS);
    },

    wellKnown(req) {
      const path = new URL(req.url).pathname;
      if (!PROTECTED_RESOURCE_PATHS.includes(path)) return null;
      // Public documents, for any client to read, from a page too.
      const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-allow-headers": "mcp-protocol-version" };
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (req.method !== "GET" && req.method !== "HEAD") return json(new ApiError(405, "method_not_allowed", `Use GET on ${path}.`).body(), 405, { ...API_HEADERS, ...cors });
      const as = ctx.authorization;
      if (!as) {
        return json(
          new ApiError(404, "not_found", "This Fontego has no authorization server for its MCP.", `Connect with your session (fontego mcp add) or a token, at ${origin}${MCP_PATH}.`).body(),
          404,
          { ...API_HEADERS, ...cors },
        );
      }
      return json(protectedResourceMetadata(ctx.config, as, ctx.settings.displayName()), 200, { ...API_HEADERS, ...cors });
    },
  };
}
