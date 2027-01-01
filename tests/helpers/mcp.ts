/**
 * MCP client helper for integration tests (streamable HTTP + bearer key).
 *
 * YAP_TEST_MCP_REVISION picks the protocol revision the whole run speaks:
 * 2025-11-25 (the default) with the 1.x SDK's client, or 2026-07-28 with the
 * 2.x one. Connecting fails if another revision is negotiated.
 */
import { Client as ModernClient, SdkHttpError, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const LEGACY_REVISION = "2025-11-25";
export const MODERN_REVISION = "2026-07-28";
const REVISION = process.env.YAP_TEST_MCP_REVISION || LEGACY_REVISION;

export interface McpTestClient {
  client: Client;
  /** Calls a tool and parses its text content as JSON (or returns raw text). */
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  callRaw(name: string, args?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

async function connectClient(baseUrl: string, accessKey: string): Promise<Client> {
  const info = { name: "yap-tests", version: "0.0.1" };
  const url = new URL(`${baseUrl}/mcp`);
  const options = { requestInit: { headers: { authorization: `Bearer ${accessKey}` } } };
  let client: Client;
  let negotiated: string | undefined;
  if (REVISION === MODERN_REVISION) {
    const modern = new ModernClient(info, { versionNegotiation: { mode: { pin: MODERN_REVISION } } });
    try {
      await modern.connect(new ModernTransport(url, options));
    } catch (err) {
      // This client keeps what the server said out of the message; the tests read it there.
      const said = err instanceof SdkHttpError ? err.data.text : undefined;
      throw said ? new Error(`${(err as Error).message}: ${said}`, { cause: err }) : err;
    }
    negotiated = modern.getNegotiatedProtocolVersion();
    // The tests use only what the two clients have in common.
    client = modern as unknown as Client;
  } else if (REVISION === LEGACY_REVISION) {
    client = new Client(info);
    const transport = new StreamableHTTPClientTransport(url, options);
    await client.connect(transport);
    negotiated = transport.protocolVersion;
  } else {
    throw new Error(`YAP_TEST_MCP_REVISION must be ${LEGACY_REVISION} or ${MODERN_REVISION}, got ${REVISION}`);
  }
  if (negotiated !== REVISION) {
    await client.close();
    throw new Error(`expected MCP revision ${REVISION}, negotiated ${negotiated}`);
  }
  return client;
}

export async function connectMcp(baseUrl: string, accessKey: string): Promise<McpTestClient> {
  const client = await connectClient(baseUrl, accessKey);
  const callRaw = async (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  return {
    client,
    callRaw,
    call: async (name, args = {}) => {
      const result: any = await callRaw(name, args);
      if (result.isError) {
        const text = result.content?.map((c: any) => c.text).join("\n") ?? "tool error";
        throw new Error(text);
      }
      const text = result.content?.find((c: any) => c.type === "text")?.text;
      if (text === undefined) return result;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    close: () => client.close(),
  };
}
