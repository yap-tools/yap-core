/**
 * The MCP endpoint: collects the tools and resources once, at start-up, and
 * answers every /mcp request with the official SDK.
 *
 * There are no sessions. The SDK asks for a fresh server per request, and the
 * factory here fills it from the collected definitions, so one registration
 * serves every protocol revision: 2026-07-28 natively, and the older ones
 * through the SDK's stateless mode.
 *
 * It is also the last stop before a client: an error a tool or a resource did
 * not mean for the caller is logged here and answered as a bare internal error.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import {
  createMcpHandler,
  legacyStatelessFallback,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type AuthInfo,
  type CallToolResult,
  type ServerExtension,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import type { z } from "zod";

import type { YapLogger } from "../logger.js";
import type { SessionAuth } from "../server.js";
import { INTERNAL_ERROR_MESSAGE } from "./call.js";

/** The largest request body /mcp reads (12 MiB); beyond it, 413. */
export const MAX_MCP_REQUEST_BYTES = 12 * 1024 * 1024;

/** A tool error whose message is meant for the caller: it becomes the text of an `isError` result. */
export class ToolError extends Error {}

/** One /mcp request, as handlers the SDK gives no request to find it (mcp/events.ts). */
export interface McpCall {
  session: SessionAuth;
  /** Checks the request's credential again: `expired` can sign in again, `revoked` cannot. */
  credentialStanding(): Promise<"valid" | "expired" | "revoked">;
  /** Ends the response where it is, without a result. The client sees the connection close. */
  close(): void;
}

/** What authentication resolved for one request. */
export type McpCaller = Pick<McpCall, "session" | "credentialStanding">;

export interface ToolContext {
  /** Who is calling: what authentication resolved for this request. */
  session: SessionAuth;
}

type ToolResult = string | CallToolResult;

interface ToolBase {
  name: string;
  description: string;
  annotations?: ToolAnnotations;
  _meta?: { ui?: Record<string, unknown>; [key: string]: unknown };
}

/** A tool with arguments; `execute` gets them validated. */
export interface ToolWithArgs<P extends z.ZodObject> extends ToolBase {
  parameters: P;
  execute(args: z.infer<P>, ctx: ToolContext): Promise<ToolResult>;
}

/** A tool without arguments; whatever a client sends along is ignored. */
export interface ToolWithoutArgs extends ToolBase {
  parameters?: undefined;
  execute(args: undefined, ctx: ToolContext): Promise<ToolResult>;
}

/** Registers a tool. A string result becomes one text content item. */
export interface AddTool {
  <P extends z.ZodObject>(tool: ToolWithArgs<P>): void;
  (tool: ToolWithoutArgs): void;
}

export interface ResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  load(): Promise<{ text: string; _meta?: Record<string, unknown> }>;
}

export interface McpSurfaceOptions {
  name: string;
  version: string;
  instructions: string;
  logger: YapLogger;
  /** Serve only the revisions before 2026-07-28; a newer client falls back to one of them. */
  legacyOnly: boolean;
  /** Protocol extensions to serve, given the way to the request being handled. */
  extensions?(currentCall: () => McpCall): ServerExtension[];
}

export interface McpSurface {
  addTool: AddTool;
  addResource(resource: ResourceDefinition): void;
  /** Answers one request whose caller is already authenticated. */
  handle(request: Request, caller: McpCaller): Promise<Response>;
  close(): Promise<void>;
}

/** The caller, in the shape the SDK carries from a request to its handlers. */
function toAuthInfo(session: SessionAuth): AuthInfo {
  // The SDK checks no token itself, so it is not given the credential.
  return { token: "", clientId: session.userId, scopes: [], extra: { session } };
}

function sessionOf(authInfo: AuthInfo | undefined): SessionAuth {
  const session = authInfo?.extra?.session as SessionAuth | undefined;
  if (!session) throw new Error("an MCP request reached the server without a caller");
  return session;
}

export function createMcpSurface(options: McpSurfaceOptions): McpSurface {
  const { logger } = options;
  const tools: (ToolWithArgs<z.ZodObject> | ToolWithoutArgs)[] = [];
  const resources: ResourceDefinition[] = [];
  const calls = new AsyncLocalStorage<McpCall>();
  const extensions = options.extensions?.(() => {
    const call = calls.getStore();
    if (!call) throw new Error("no MCP request is being handled");
    return call;
  });

  async function runTool(execute: () => Promise<ToolResult>): Promise<CallToolResult> {
    try {
      const result = await execute();
      return typeof result === "string" ? { content: [{ type: "text", text: result }] } : result;
    } catch (err) {
      // Anything but a ToolError (a storage error from an index or constraint,
      // a bug) could name tables, indexes and values in its message, and the
      // SDK would send that message on.
      if (!(err instanceof ToolError)) logger.error("unhandled MCP tool error", err);
      const text = err instanceof ToolError ? err.message : `internal: ${INTERNAL_ERROR_MESSAGE}`;
      return { content: [{ type: "text", text }], isError: true };
    }
  }

  async function readResource({ uri, mimeType, load }: ResourceDefinition) {
    try {
      return { contents: [{ uri, mimeType, ...(await load()) }] };
    } catch (err) {
      logger.error("unhandled MCP resource error", err);
      throw new ProtocolError(ProtocolErrorCode.InternalError, INTERNAL_ERROR_MESSAGE);
    }
  }

  function createServer({ authInfo }: { authInfo?: AuthInfo }): McpServer {
    const ctx: ToolContext = { session: sessionOf(authInfo) };
    const server = new McpServer(
      { name: options.name, version: options.version },
      {
        instructions: options.instructions,
        // The lists are fixed while the server runs.
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        logger,
        ...(extensions ? { extensions } : {}),
      },
    );
    const call = calls.getStore();
    // Each request has a server of its own, so closing it ends that request alone.
    if (call) call.close = () => void server.close().catch((err) => logger.error("closing an MCP request failed", err));
    for (const tool of tools) {
      const { name, description, annotations, _meta } = tool;
      const config = { description, annotations, _meta };
      if (tool.parameters) {
        server.registerTool(name, { ...config, inputSchema: tool.parameters }, (args) => runTool(() => tool.execute(args, ctx)));
      } else {
        server.registerTool(name, config, () => runTool(() => tool.execute(undefined, ctx)));
      }
    }
    for (const resource of resources) {
      const { name, uri, description, mimeType } = resource;
      server.registerResource(name, uri, { description, mimeType }, () => readResource(resource));
    }
    return server;
  }

  // Refused requests land here as well as failures, so it is not an error log.
  const onerror = (err: Error) => logger.warn("MCP request refused or failed", err);
  const limits = { maxRequestBodySize: MAX_MCP_REQUEST_BYTES };
  const handler = options.legacyOnly
    ? { fetch: legacyStatelessFallback(createServer, onerror, limits), close: async () => {} }
    : createMcpHandler(createServer, { ...limits, onerror, logger });

  return {
    addTool: (tool: ToolWithArgs<z.ZodObject> | ToolWithoutArgs) => void tools.push(tool),
    addResource: (resource) => void resources.push(resource),
    handle: (request, caller) => calls.run({ ...caller, close: () => {} }, () => handler.fetch(request, { authInfo: toAuthInfo(caller.session) })),
    close: () => handler.close(),
  };
}
