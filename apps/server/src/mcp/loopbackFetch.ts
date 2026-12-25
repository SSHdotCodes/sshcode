// @effect-diagnostics nodeBuiltinImport:off - The point is Node's own HTTP client.
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import type { McpHttpResponse } from "@t3tools/shared/mcpResponsePayloads";

/**
 * `fetch` for SSHCode's own MCP endpoint on this computer. Every ACP agent keeps a bridge process
 * for as long as it lives, and the first use of Node's `fetch` adds 11 MB to it. That one
 * also gives up on an answer that stays quiet for five minutes; a tool may take longer.
 */
export function loopbackFetch(url: string, init: RequestInit = {}): Promise<McpHttpResponse> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.request(
      url,
      {
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string>,
        // No idle sockets: a kept one can be closed by the server just as it is used again.
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: {
            get: (name) => {
              const value = response.headers[name.toLowerCase()];
              return Array.isArray(value) ? value.join(", ") : (value ?? null);
            },
          },
          body: NodeStream.Readable.toWeb(response) as ReadableStream<Uint8Array<ArrayBuffer>>,
        });
      },
    );
    request.on("error", reject);
    request.end(init.body as string | undefined);
  });
}
