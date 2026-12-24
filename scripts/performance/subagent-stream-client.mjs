// One client of the streaming load test (`live-list-clients-load.ts --clients N`), in its own
// process so its work never counts as the server's. Speaks the RPC protocol over a raw socket:
// subscribes to the chat list and one open chat like the apps do, acks every chunk, and counts
// what arrived. The parent talks to it over IPC: `reset` starts a window, `report` answers it.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const options = JSON.parse(process.argv[2]);
const serverRequire = NodeModule.createRequire(
  NodePath.join(import.meta.dirname, "../../apps/server/package.json"),
);
const { NodeWS } = await import(
  NodeURL.pathToFileURL(serverRequire.resolve("@effect/platform-node/NodeSocket")).href
);
const { WebSocket } = NodeWS;

/** Kinds as the apps connect: the Mac app, a browser, and a phone on Wi-Fi or on weak data. */
const KINDS = {
  desktop: { deflateFrames: false, phone: false },
  browser: { deflateFrames: true, phone: false },
  phone: { deflateFrames: false, phone: true },
  "slow-phone": { deflateFrames: false, phone: true, bytesPerSecond: 48 * 1024, delayMs: 120 },
};
const kind = KINDS[options.kind];
if (kind === undefined) throw new Error(`Unknown client kind ${options.kind}`);

/** A weak link in front of the server: a byte rate and a delay each way, with little buffering. */
async function throttledPort(port) {
  const server = NodeNet.createServer({ highWaterMark: 4096 }, (near) => {
    const far = NodeNet.connect({ port, host: "127.0.0.1", highWaterMark: 4096 });
    const close = () => {
      near.destroy();
      far.destroy();
    };
    near.on("error", close).on("close", close);
    far.on("error", close).on("close", close);
    near.on("data", (data) => setTimeout(() => far.write(data), kind.delayMs));
    far.on("data", (data) => {
      far.pause();
      setTimeout(() => near.write(data), kind.delayMs);
      setTimeout(() => far.resume(), (data.length / kind.bytesPerSecond) * 1000);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

const url = new URL(options.url);
if (kind.phone) {
  url.searchParams.set("messageCompression", "deflate-raw");
  url.searchParams.set("messageFraming", "chunks-v1");
}
if (kind.bytesPerSecond !== undefined) url.port = String(await throttledPort(Number(url.port)));

const socket = new WebSocket(url, { perMessageDeflate: kind.deflateFrames });
socket.binaryType = "nodebuffer";

const emptyWindow = () => ({
  startedAt: performance.now(),
  wireBytes: socket._socket?.bytesRead ?? 0,
  jsonBytes: 0,
  messages: 0,
  list: { chunks: 0, items: 0, bytes: 0, snapshots: 0, ages: [], changes: {} },
  chat: { chunks: 0, items: 0, bytes: 0, snapshots: 0, ages: [] },
});
let current = emptyWindow();
const seenTs = new Map();
const rows = new Map();
const lastRows = new Map();
let orderingErrors = 0;
let ended = null;
let lastChatSequence = -1;
let nextId = 1;
const streams = new Map();

const send = (message) => socket.send(JSON.stringify(message));
const subscribe = (tag, payload, onItems) => {
  const id = String(nextId++);
  streams.set(id, onItems);
  send({ _tag: "Request", id, tag, payload, headers: [] });
  return id;
};

const onList = (items, bytes) => {
  keep("list", items);
  const { list } = current;
  list.chunks += 1;
  list.items += items.length;
  list.bytes += bytes;
  const now = Date.now();
  for (const item of items) {
    if (item.kind === "snapshot") {
      list.snapshots += 1;
      for (const row of item.snapshot.threads) rows.set(row.id, row.updatedAt);
    }
    if (item.kind !== "thread.updated") continue;
    const before = lastRows.get(item.thread.id);
    lastRows.set(item.thread.id, item.thread);
    if (before !== undefined) {
      // Why the server sent this row again: the fields that differ, or only its time.
      const changed =
        Object.keys({ ...before, ...item.thread })
          .filter((key) => key !== "updatedAt")
          .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(item.thread[key]))
          .join("+") || "nothing";
      list.changes[changed] = (list.changes[changed] ?? 0) + 1;
    }
    const previous = rows.get(item.thread.id);
    if (previous !== undefined && previous > item.thread.updatedAt) orderingErrors += 1;
    rows.set(item.thread.id, item.thread.updatedAt);
    list.ages.push(now - Date.parse(item.thread.updatedAt));
  }
};

const onChat = (items, bytes) => {
  keep("chat", items);
  const { chat } = current;
  chat.chunks += 1;
  chat.items += items.length;
  chat.bytes += bytes;
  const now = Date.now();
  for (const item of items) {
    if (item.kind === "snapshot") {
      chat.snapshots += 1;
      lastChatSequence = item.snapshotSequence;
    }
    if (item.kind !== "event") continue;
    if (item.sequence <= lastChatSequence) orderingErrors += 1;
    lastChatSequence = item.sequence;
    const text = item.event.payload?.text;
    if (typeof text !== "string") continue;
    // The agent stamps each piece of text with the moment it left.
    const stamps = text.match(/ts=(\d{13})/g);
    if (stamps === null) continue;
    const sentAt = Number(stamps.at(-1).slice(3));
    const id = item.event.payload.id;
    if (sentAt <= (seenTs.get(id) ?? 0)) continue;
    seenTs.set(id, sentAt);
    chat.ages.push(now - sentAt);
  }
};

let partial;
let partialReceived = 0;
const wholeMessage = (data, isBinary) => {
  if (!isBinary) return data.toString("utf8");
  if (data.length >= 12 && data.readUInt32BE(0) === 0x54334331) {
    const total = data.readUInt32BE(4);
    const offset = data.readUInt32BE(8);
    if (offset === 0) {
      partial = Buffer.allocUnsafe(total);
      partialReceived = 0;
    }
    partialReceived += data.copy(partial, offset, 12);
    return partialReceived === total ? NodeZlib.inflateRawSync(partial).toString("utf8") : null;
  }
  return NodeZlib.inflateRawSync(data).toString("utf8");
};

// Real items for micro benchmarks: LOAD_CLIENT_DUMP=/tmp/items.json with `--clients 1`.
const dump = process.env.LOAD_CLIENT_DUMP;
const dumped = { list: [], chat: [] };
const keep = (lane, items) => {
  if (!dump || dumped[lane].length >= 400) return;
  dumped[lane].push(
    ...items.filter((item) => item.kind !== "snapshot" && item.kind !== "synchronized"),
  );
};

socket.on("message", (data, isBinary) => {
  const text = wholeMessage(data, isBinary);
  current.messages += 1;
  if (text === null) return;
  current.jsonBytes += text.length;
  const parsed = JSON.parse(text);
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (message._tag === "Chunk") {
      send({ _tag: "Ack", requestId: message.requestId });
      streams.get(message.requestId)?.(message.values, text.length);
    } else if (message._tag === "Exit" || message._tag === "Defect") {
      if (streams.has(message.requestId) || message._tag === "Defect")
        ended = JSON.stringify(message).slice(0, 500);
    }
  }
});
socket.on("error", (error) => {
  ended = String(error);
});
socket.on("close", (code) => {
  ended ??= `closed ${code}`;
});
socket.on("open", () => {
  subscribe(
    options.listMethod,
    { omitIdleSubagents: true, omitIdleAppOwnedSubagents: true, requestCompletionMarker: true },
    onList,
  );
  subscribe(
    options.chatMethod,
    {
      threadId: options.threadId,
      requestCompletionMarker: true,
      acceptBoundedSnapshot: true,
      acceptCompactTurnItems: true,
      acceptCompactIds: true,
      acceptDedupedBodies: true,
      acceptTextAppends: true,
    },
    onChat,
  );
  process.send({ type: "ready" });
});
setInterval(() => socket.readyState === 1 && send({ _tag: "Ping" }), 10_000).unref();

const percentile = (values, p) => {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};
const lane = ({ ages, ...counts }) => ({
  ...counts,
  p50Ms: percentile(ages, 0.5),
  p95Ms: percentile(ages, 0.95),
  maxMs: Math.max(0, ...ages),
});

process.on("message", (message) => {
  if (message === "reset") {
    current = emptyWindow();
    return;
  }
  if (message === "report") {
    process.send({
      type: "report",
      kind: options.kind,
      seconds: (performance.now() - current.startedAt) / 1000,
      wireBytes: (socket._socket?.bytesRead ?? 0) - current.wireBytes,
      jsonBytes: current.jsonBytes,
      messages: current.messages,
      list: lane(current.list),
      chat: lane(current.chat),
      orderingErrors,
      ended,
      rows: rows.size,
    });
    return;
  }
  if (message === "stop") {
    if (dump) NodeFS.writeFileSync(dump, JSON.stringify(dumped));
    socket.terminate();
    process.exit(0);
  }
});
process.on("disconnect", () => process.exit(0));
