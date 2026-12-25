// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  allowLongUpload,
  closeVanishedClients,
  dropSilentClientsOnClose,
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleTunnelConnections,
  TUNNEL_IDLE_TIMEOUT_MS,
} from "./httpResponseErrorGuard.ts";

const servers: NodeHttp.Server[] = [];

function listen(server: NodeHttp.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as NodeNet.AddressInfo).port);
    });
  });
}

function fetchStatus(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.get({ host: "127.0.0.1", port, path }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.setTimeout(5_000, () => reject(new Error("request timed out")));
  });
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
  }
});

describe("guardHttpResponseWriteErrors", () => {
  it("contains an upgrade socket write failure instead of crashing the process", async () => {
    const writeErrors: unknown[] = [];
    const failureObserved = Promise.withResolvers<void>();
    const server = guardHttpResponseWriteErrors(NodeHttp.createServer(), (error) => {
      writeErrors.push(error);
      failureObserved.resolve();
    });

    server.on("upgrade", (_request, socket) => {
      // Simulate the client vanishing while the auth rejection response is
      // written to the upgrade socket: the write failure surfaces as an
      // "error" event on a socket Node's http server no longer listens to.
      socket.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    });

    const port = await listen(server);

    const client = NodeNet.connect(port, "127.0.0.1", () => {
      client.write(
        [
          "GET /rpc HTTP/1.1",
          "Host: 127.0.0.1",
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
    });
    client.on("error", () => {});

    await failureObserved.promise;
    client.destroy();

    expect(writeErrors).toHaveLength(1);
    expect(writeErrors[0]).toBeInstanceOf(Error);
    expect((writeErrors[0] as NodeJS.ErrnoException).code).toBe("EPIPE");

    // The process survived the failed write and the server keeps serving.
    server.on("request", (_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    });
    await expect(fetchStatus(port, "/")).resolves.toBe(200);
  });

  it("arms every response with an error listener without disturbing normal traffic", async () => {
    const writeErrors: unknown[] = [];
    let responseErrorListeners = -1;
    const server = guardHttpResponseWriteErrors(NodeHttp.createServer(), (error) => {
      writeErrors.push(error);
    });

    server.on("request", (_request, response) => {
      responseErrorListeners = response.listenerCount("error");
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    });

    const port = await listen(server);

    await expect(fetchStatus(port, "/")).resolves.toBe(200);
    expect(responseErrorListeners).toBeGreaterThan(0);
    expect(writeErrors).toEqual([]);
  });
});

describe("exemptLongUploadsFromRequestTimeout", () => {
  it("keeps the request limit on every request but an accepted upload", async () => {
    const server = exemptLongUploadsFromRequestTimeout(
      NodeHttp.createServer({ requestTimeout: 50, connectionsCheckingInterval: 10 }),
    );
    const uploadArrived = Promise.withResolvers<void>();
    server.on("request", (request, response) => {
      if (request.url === "/upload") {
        allowLongUpload(request);
        uploadArrived.resolve();
      }
      request.resume().on("end", () => response.end());
    });
    const port = await listen(server);
    // Each request sends its headers and holds back its body.
    const open = (path: string) => {
      const request = NodeHttp.request({
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        headers: { "content-length": 1 },
      });
      request.on("error", () => {});
      request.flushHeaders();
      return request;
    };

    const upload = open("/upload");
    await uploadArrived.promise;
    const other = open("/other");
    // Only the server can end this request, and Node checks the older upload in the same pass.
    await new Promise((resolve) => other.once("close", resolve));

    const uploaded = new Promise<number | undefined>((resolve) =>
      upload.once("response", (response) => resolve(response.statusCode)),
    );
    upload.end("x");
    await expect(uploaded).resolves.toBe(200);
  });
});

describe("keepIdleTunnelConnections", () => {
  it.each([
    ["a tunnel on this computer", undefined, true],
    ["another device", "100.64.0.2", false],
  ] as const)("keeps an idle connection from %s: %s", async (_name, address, kept) => {
    const server = keepIdleTunnelConnections(
      NodeHttp.createServer((_request, response) => response.end()),
    );
    const accepted = Promise.withResolvers<NodeNet.Socket>();
    server.on("connection", (socket) => {
      if (address !== undefined) Object.defineProperty(socket, "remoteAddress", { value: address });
      accepted.resolve(socket);
    });
    const agent = new NodeHttp.Agent({ keepAlive: true });
    const port = await listen(server);
    for (let request = 0; request < 2; request += 1) {
      await new Promise<void>((resolve, reject) => {
        NodeHttp.get({ host: "127.0.0.1", port, agent }, (response) => {
          response.resume().once("end", resolve);
        }).on("error", reject);
      });
      const { timeout } = await accepted.promise;
      if (kept) expect(timeout).toBe(TUNNEL_IDLE_TIMEOUT_MS);
      else expect(timeout).toBeLessThan(10_000);
    }
    agent.destroy();
  });
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- the test asks this computer's own system.
const isLinux = process.platform === "linux";

describe("closeVanishedClients", () => {
  // Only the system can tell that nobody is there any more, so this asks Linux what it will do.
  it.runIf(isLinux)("has the system check on a quiet window every minute", async () => {
    const server = closeVanishedClients(NodeHttp.createServer());
    const upgraded = Promise.withResolvers<NodeNet.Socket>();
    server.on("upgrade", (_request, socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
      upgraded.resolve(socket as NodeNet.Socket);
    });
    const port = await listen(server);
    const client = NodeNet.connect({ port, host: "127.0.0.1" });
    client.write(
      "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    );
    await new Promise((resolve) => client.once("data", resolve));
    const socket = await upgraded.promise;
    const hexPort = (value: number) => `:${value.toString(16).toUpperCase().padStart(4, "0")}`;
    const row = NodeFS.readFileSync("/proc/net/tcp", "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/u))
      .find(
        ([, local, remote]) =>
          local?.endsWith(hexPort(port)) && remote?.endsWith(hexPort(client.localPort!)),
      );
    // The connection's timer: 02 is the check on a quiet peer, then hundredths of a second.
    const [timer, left] = row?.[5]?.split(":") ?? [];
    expect(timer).toBe("02");
    expect(Number.parseInt(left!, 16)).toBeGreaterThan(5_000);
    expect(Number.parseInt(left!, 16)).toBeLessThanOrEqual(6_000);
    client.destroy();
    socket.destroy();
  });
});

describe("dropSilentClientsOnClose", () => {
  it("closes although a window and a download went silent, and lets an answer finish first", async () => {
    const server = dropSilentClientsOnClose(NodeHttp.createServer(), 200);
    const arrived = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    // Neither of these two ever hears from its client again.
    server.on("upgrade", (_request, socket) => {
      socket.on("error", () => {});
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
      arrived[0]!.resolve();
    });
    server.on("request", (request, response) => {
      response.write("part");
      arrived[request.url === "/download" ? 1 : 2]!.resolve();
      if (request.url === "/answer") setTimeout(() => response.end(" and the rest"), 50);
    });
    const port = await listen(server);
    const send = (head: string) => {
      const socket = NodeNet.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
      let received = "";
      socket.on("error", () => {});
      socket.on("data", (data) => (received += String(data)));
      socket.write(`${head}\r\nHost: x\r\n\r\n`);
      return { ended: new Promise((resolve) => socket.once("end", () => resolve(received))) };
    };
    send("GET /ws HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket");
    send("GET /download HTTP/1.1");
    const answer = send("GET /answer HTTP/1.1\r\nConnection: close");
    await Promise.all(arrived.map(({ promise }) => promise));

    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await expect(answer.ended).resolves.toContain("and the rest");
  });
});
