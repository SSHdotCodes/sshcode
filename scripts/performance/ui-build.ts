// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Headless Chrome and its local build server.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import { chromium } from "playwright-core";

const CHROME = [
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => NodeFS.existsSync(path));
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

/** Serves one build's files and passes everything else to the shared server. */
export async function serveBuild(directory: string, serverPort: number, delay = 0) {
  /** Half the trip to a server further away; equal waits keep everything in order. */
  const oneWay = delay / 2;
  const travel = (arrive: () => void) => {
    if (oneWay > 0) setTimeout(arrive, oneWay);
    else arrive();
  };
  function carry(from: NodeStream.Duplex, to: NodeStream.Duplex) {
    if (oneWay === 0) {
      from.pipe(to);
      return;
    }
    from.on("data", (chunk) => travel(() => to.write(chunk)));
    from.on("end", () => travel(() => to.end()));
  }

  const upstream = { host: "127.0.0.1", port: serverPort };
  const server = NodeHttp.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    if (/^\/(api|oauth|ws|mcp|\.well-known)(\/|$)/.test(path)) {
      const proxied = NodeHttp.request(
        { ...upstream, method: request.method, path: request.url, headers: request.headers },
        (reply) => {
          travel(() => {
            response.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(response);
          });
        },
      );
      proxied.on("error", () => response.destroy());
      travel(() => request.pipe(proxied));
      return;
    }
    const file = NodePath.join(directory, path);
    const found =
      file.startsWith(directory) && NodeFS.existsSync(file) && NodeFS.statSync(file).isFile();
    const served = found ? file : NodePath.join(directory, "index.html");
    response.writeHead(200, {
      "content-type": TYPES[NodePath.extname(served)] ?? "application/octet-stream",
      "cache-control": found && path.startsWith("/assets/") ? "max-age=31536000" : "no-cache",
    });
    NodeFS.createReadStream(served).pipe(response);
  });
  server.on("upgrade", (request, socket, head) => {
    const proxied = NodeHttp.request({ ...upstream, path: request.url, headers: request.headers });
    proxied.on("response", (reply) => {
      reply.resume();
      socket.destroy();
    });
    proxied.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
      const lines = Object.entries(reply.headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
      upstreamSocket.write(head);
      socket.write(upstreamHead);
      carry(upstreamSocket, socket);
      carry(socket, upstreamSocket);
      upstreamSocket.on("error", () => socket.destroy());
      socket.on("close", () => travel(() => upstreamSocket.destroy()));
      upstreamSocket.on("close", () => travel(() => socket.destroy()));
      socket.on("error", () => upstreamSocket.destroy());
    });
    proxied.on("error", () => socket.destroy());
    proxied.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port");
  return { origin: `http://127.0.0.1:${address.port}`, server };
}

export function launchBrowser(home?: string) {
  return chromium.launch({
    ...(CHROME === undefined ? {} : { executablePath: CHROME }),
    ...(home && { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home } }),
    headless: true,
    // Only this benchmark's own server may be reached.
    args: [
      "--disable-extensions",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
}
