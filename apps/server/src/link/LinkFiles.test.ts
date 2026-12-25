// @effect-diagnostics nodeBuiltinImport:off -- temp folder fixtures and realpath checks in tests.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  LINK_LIMITS,
  type LinkFileFrame,
  type LinkFileReadResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import {
  makeRemoteLinkFileSeam,
  makeRuntimeTransport,
} from "../orchestration-v2/RemoteLinkRuntime.ts";
import type { RemoteLinkServiceShape } from "../orchestration-v2/RemoteLinkService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LinkFolderReader from "../workspace/LinkFolderReader.ts";
import { makeInMemoryWirePair } from "./fakeLinkHost.test-utils.ts";
import { alwaysOffLinkRequireGate, type LinkRuntimeService } from "./LinkRuntime.ts";
import {
  formatLinkFileResult,
  formatLocalLinkFolderPointer,
  LINK_FILE_DENIED_MESSAGE,
  linkFileErrorMessage,
  makeLinkFileSeam,
  resolveFolderRealPath,
  validateLinkFilesInput,
} from "./LinkFiles.ts";
import {
  LinkSocketRegistry,
  runLinkSocketSession,
  type LinkFileResponsePayload,
} from "./LinkSocketSession.ts";

const readerLayer = LinkFolderReader.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-files-test-" });
  return yield* Effect.promise(() => NodeFSP.realpath(raw));
});

const writeFixture = (folder: string, relative: string, content: string) =>
  Effect.promise(async () => {
    const full = NodePath.join(folder, relative);
    await NodeFSP.mkdir(NodePath.dirname(full), { recursive: true });
    await NodeFSP.writeFile(full, content, "utf8");
  });

describe("LinkFiles answering side & L4 socket seam (§7, §8.1-8.6, §10, §11, §13 L7a)", () => {
  it.live(
    "attack: answering side ignores absolute paths, injected folder fields, and unknown fields like regex",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* LinkFolderReader.LinkFolderReader;
          const folderA = yield* makeTempFolder;
          const folderB = yield* makeTempFolder;
          yield* writeFixture(folderA, "hello.txt", "line1\n(a+)+$ literal\n");
          yield* writeFixture(folderB, "secret.txt", "wrong folder data\n");

          const seam = makeLinkFileSeam({
            reader,
            resolveFolder: () => Effect.succeed({ folder: folderA }),
          });
          const linkId = CommandId.make("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f");

          // Attack 1: absolute path to a file outside the shared folder.
          const absRes = yield* seam.onFileRequest(linkId, {
            t: "file",
            id: "f-abs",
            op: "read",
            args: { path: NodePath.join(folderB, "secret.txt") },
          });
          expect(absRes).toEqual({ ok: false, error: "denied" });

          // Attack 2: peer injects `folder`, `root`, `cwd` and `extraSecretPatterns` into frame/args.
          const injectedFrame = {
            t: "file",
            id: "f-folder",
            op: "read",
            folder: folderB,
            args: { path: "secret.txt", folder: folderB, root: folderB, cwd: folderB },
          } as unknown as LinkFileFrame;
          const injectedRes = yield* seam.onFileRequest(linkId, injectedFrame);
          expect(injectedRes).toEqual({ ok: false, error: "denied" });

          // Attack 3: peer injects `regex: true` in search; search remains plain-text only.
          const regexFrame = {
            t: "file",
            id: "f-regex",
            op: "search",
            args: { query: "(a+)+$", regex: true, folder: folderB },
          } as unknown as LinkFileFrame;
          const regexRes = yield* seam.onFileRequest(linkId, regexFrame);
          expect(regexRes.ok).toBe(true);
          if (regexRes.ok && "matches" in regexRes.result) {
            expect(regexRes.result.matches).toEqual([
              { path: "hello.txt", line: 2, text: "(a+)+$ literal" },
            ]);
          } else {
            expect.unreachable("expected search result");
          }
        }).pipe(Effect.provide(readerLayer)),
      ),
  );

  it.live(
    "policy off mid-link refuses the next file op without reconnect on a live L4 socket session (both directions)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* LinkFolderReader.LinkFolderReader;
          const hostFolder = yield* makeTempFolder;
          const dialerFolder = yield* makeTempFolder;
          yield* writeFixture(hostFolder, "host.txt", "from host\n");
          yield* writeFixture(dialerFolder, "dialer.txt", "from dialer\n");

          const hostAllowed = yield* Ref.make(true);
          const dialerAllowed = yield* Ref.make(true);

          const hostSeam = makeLinkFileSeam({
            reader,
            resolveFolder: () =>
              Effect.map(Ref.get(hostAllowed), (ok) => (ok ? { folder: hostFolder } : undefined)),
          });
          const dialerSeam = makeLinkFileSeam({
            reader,
            resolveFolder: () =>
              Effect.map(Ref.get(dialerAllowed), (ok) =>
                ok ? { folder: dialerFolder } : undefined,
              ),
          });

          const pair = makeInMemoryWirePair();
          const hostRegistry = new LinkSocketRegistry();
          const dialerRegistry = new LinkSocketRegistry();
          const hostReady = yield* Deferred.make<void>();
          const dialerReady = yield* Deferred.make<void>();
          const hostPending = new Map<string, Deferred.Deferred<LinkFileResponsePayload>>();
          const dialerPending = new Map<string, Deferred.Deferred<LinkFileResponsePayload>>();

          const linkId = "0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f";

          const hostFiber = yield* runLinkSocketSession({
            linkId,
            role: "host",
            socket: pair.a.socket,
            registry: hostRegistry,
            getLinkState: () => "active",
            lookupSeenMessage: () => undefined,
            recordSeenMessage: () => Effect.void,
            checkMessageRate: () => true,
            checkFileOpRate: () => true,
            callbacks: {
              onFileRequest: (frame) => hostSeam.onFileRequest(linkId, frame),
              onFileResponse: (id, response) => {
                const d = hostPending.get(id);
                return d ? Deferred.succeed(d, response).pipe(Effect.asVoid) : Effect.void;
              },
            },
            onRegistered: () => Deferred.succeed(hostReady, undefined).pipe(Effect.asVoid),
          }).pipe(Effect.forkChild);

          const dialerFiber = yield* runLinkSocketSession({
            linkId,
            role: "dialer",
            socket: pair.b.socket,
            registry: dialerRegistry,
            getLinkState: () => "active",
            lookupSeenMessage: () => undefined,
            recordSeenMessage: () => Effect.void,
            checkMessageRate: () => true,
            checkFileOpRate: () => true,
            callbacks: {
              onFileRequest: (frame) => dialerSeam.onFileRequest(linkId, frame),
              onFileResponse: (id, response) => {
                const d = dialerPending.get(id);
                return d ? Deferred.succeed(d, response).pipe(Effect.asVoid) : Effect.void;
              },
            },
            onRegistered: () => Deferred.succeed(dialerReady, undefined).pipe(Effect.asVoid),
          }).pipe(Effect.forkChild);

          yield* Deferred.await(hostReady);
          yield* Deferred.await(dialerReady);

          const ask = (
            registry: LinkSocketRegistry,
            pending: Map<string, Deferred.Deferred<LinkFileResponsePayload>>,
            id: string,
            path: string,
          ) =>
            Effect.gen(function* () {
              const d = yield* Deferred.make<LinkFileResponsePayload>();
              pending.set(id, d);
              yield* registry.get(linkId)!.sendFrame({ t: "file", id, op: "read", args: { path } });
              return yield* Deferred.await(d);
            });

          // Dialer reads host's folder.
          const r1 = yield* ask(dialerRegistry, dialerPending, "f-1", "host.txt");
          expect(r1.ok).toBe(true);
          if (r1.ok && "text" in r1.result) expect(r1.result.text).toBe("from host\n");

          // Host reads dialer's folder (symmetric!).
          const r2 = yield* ask(hostRegistry, hostPending, "f-2", "dialer.txt");
          expect(r2.ok).toBe(true);
          if (r2.ok && "text" in r2.result) expect(r2.result.text).toBe("from dialer\n");

          // Host flips folder policy to Off mid-link without reconnect.
          yield* Ref.set(hostAllowed, false);
          const r3 = yield* ask(dialerRegistry, dialerPending, "f-3", "host.txt");
          expect(r3).toEqual({ ok: false, error: "policy" });
          expect(linkFileErrorMessage("policy")).toBe(LINK_FILE_DENIED_MESSAGE);

          // Dialer flips folder policy to Off mid-link without reconnect.
          yield* Ref.set(dialerAllowed, false);
          const r4 = yield* ask(hostRegistry, hostPending, "f-4", "dialer.txt");
          expect(r4).toEqual({ ok: false, error: "policy" });

          yield* hostRegistry.closeAll();
          yield* dialerRegistry.closeAll();
          yield* Effect.ignore(Fiber.await(hostFiber));
          yield* Effect.ignore(Fiber.await(dialerFiber));
        }).pipe(Effect.provide(readerLayer)),
      ),
  );

  it.live("resolveFolderRealPath fixes symlinked paths to their real directory path (§8.2)", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const real = yield* makeTempFolder;
        const parent = yield* makeTempFolder;
        const symlink = NodePath.join(parent, "link-dir");
        yield* Effect.promise(() => NodeFSP.symlink(real, symlink));
        const threadId = ThreadId.make("t-real");
        const resolved = yield* resolveFolderRealPath(threadId, symlink);
        expect(resolved).toEqual({ ownerThreadId: threadId, directory: real });
        const none = yield* resolveFolderRealPath(threadId, null);
        expect(none).toEqual({ ownerThreadId: null, directory: null });
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live(
    "RemoteLinkRuntime file seam orders behind queued ended events (H2) and transport forwards sendFileRequest",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* LinkFolderReader.LinkFolderReader;
          const folder = yield* makeTempFolder;
          yield* writeFixture(folder, "a.txt", "hello\n");

          const linkId = CommandId.make("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f");
          const ready = yield* Deferred.make<RemoteLinkServiceShape>();
          const events =
            yield* Queue.unbounded<(service: RemoteLinkServiceShape) => Effect.Effect<void>>();
          const ended = yield* Ref.make(false);

          const fakeService = {
            resolveSharedFolder: () =>
              Effect.map(Ref.get(ended), (isEnded) => (isEnded ? undefined : { folder })),
          } as Partial<RemoteLinkServiceShape> as RemoteLinkServiceShape;
          yield* Deferred.succeed(ready, fakeService);

          // Queue an `ended` transition ahead of the file request before starting the worker.
          yield* Queue.offer(events, () => Ref.set(ended, true));

          const worker = yield* Queue.take(events).pipe(
            Effect.flatMap((event) => event(fakeService)),
            Effect.forever,
            Effect.forkChild,
          );

          const fileSeam = makeRemoteLinkFileSeam(ready, events, reader);
          const response = yield* fileSeam.onFileRequest(linkId, {
            t: "file",
            id: "f-race",
            op: "read",
            args: { path: "a.txt" },
          });
          // Must see the already-queued ended event and refuse instead of reading a.txt.
          expect(response).toEqual({ ok: false, error: "policy" });
          yield* Fiber.interrupt(worker);

          // Verify makeRuntimeTransport forwards sendFileRequest directly to runtime.sendFileRequest.
          const forwarded: Array<unknown> = [];
          const fakeRuntime = {
            sendFileRequest: (id: string, req: unknown) => {
              forwarded.push({ id, req });
              return Effect.succeed({ ok: false as const, error: "offline" as const });
            },
          } as Partial<LinkRuntimeService> as LinkRuntimeService;
          const transport = makeRuntimeTransport({
            runtime: fakeRuntime,
            requireGate: alwaysOffLinkRequireGate,
          });
          const res = yield* transport.sendFileRequest!({
            linkId,
            request: { op: "list", args: { depth: 1 } },
          });
          expect(res).toEqual({ ok: false, error: "offline" });
          expect(forwarded).toEqual([{ id: linkId, req: { op: "list", args: { depth: 1 } } }]);
        }).pipe(Effect.provide(readerLayer)),
      ),
  );
});

describe("LinkFiles asking-side validation, formatting, clipping & error sentences (§7, §8.1, §8.6)", () => {
  it("refuses lineCount 2001, depth 3, query > 256, and missing required params", () => {
    expect(validateLinkFilesInput({ op: "read", path: "a.ts", lineCount: 2001 }).ok).toBe(false);
    expect(validateLinkFilesInput({ op: "read", path: "a.ts", lineCount: 0 }).ok).toBe(false);
    expect(validateLinkFilesInput({ op: "read", path: "a.ts", startLine: 0 }).ok).toBe(false);
    expect(validateLinkFilesInput({ op: "read" }).ok).toBe(false);
    expect(validateLinkFilesInput({ op: "list", depth: 3 }).ok).toBe(false);
    expect(validateLinkFilesInput({ op: "list", depth: 0 }).ok).toBe(false);
    expect(validateLinkFilesInput({ op: "search" }).ok).toBe(false);
    expect(
      validateLinkFilesInput({ op: "search", query: "x".repeat(LINK_LIMITS.searchQueryChars + 1) })
        .ok,
    ).toBe(false);

    // Valid defaults: list depth 1, read startLine 1 & lineCount 300, search plain query.
    expect(validateLinkFilesInput({ op: "list" })).toEqual({
      ok: true,
      request: { op: "list", args: { depth: 1 } },
    });
    expect(validateLinkFilesInput({ op: "read", path: "src/a.ts" })).toEqual({
      ok: true,
      request: { op: "read", args: { path: "src/a.ts", startLine: 1, lineCount: 300 } },
    });
  });

  it("clips oversized answers from a peer to §8.6 limits and marks truncated", () => {
    // Oversized read (> 128 KiB)
    const oversizedRead: LinkFileReadResult = {
      text: "a".repeat(LINK_LIMITS.readBytes + 4096),
      version: "0123456789abcdef0123456789abcdef",
      totalLines: 1,
    };
    const formattedRead = formatLinkFileResult({
      peerName: "Bob",
      request: { op: "read", args: { path: "big.txt", startLine: 1, lineCount: 300 } },
      result: oversizedRead,
    });
    expect(formattedRead.ok).toBe(true);
    if (formattedRead.ok) {
      expect(formattedRead.text).toContain(
        "“Bob” (another computer) · big.txt · lines 1 to 1 of 1 · version 0123456789abcdef0123456789abcdef",
      );
      expect(formattedRead.text).toContain("truncated");
      const body = formattedRead.text.split("\n").slice(1, -1).join("\n");
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(LINK_LIMITS.readBytes);
    }

    // Oversized list (> 1000 entries)
    const entries = Array.from({ length: LINK_LIMITS.listEntries + 5 }, (_, i) => ({
      path: `f${i}.txt`,
      kind: "file" as const,
      size: 1200,
    }));
    const formattedList = formatLinkFileResult({
      peerName: "Bob",
      request: { op: "list", args: { depth: 1 } },
      result: { entries, truncated: false },
    });
    expect(formattedList.ok).toBe(true);
    if (formattedList.ok) {
      expect(formattedList.text).toContain("f0.txt  1.2 KB");
      expect(formattedList.text).toContain("truncated");
      expect(formattedList.text).not.toContain(`f${LINK_LIMITS.listEntries}.txt`);
    }

    // Oversized search (> 200 matches)
    const matches = Array.from({ length: LINK_LIMITS.searchMatches + 5 }, (_, i) => ({
      path: "src/a.ts",
      line: i + 1,
      text: "match line",
    }));
    const formattedSearch = formatLinkFileResult({
      peerName: "Bob",
      request: { op: "search", args: { query: "match" } },
      result: { matches, truncated: false, filesScanned: 1 },
    });
    expect(formattedSearch.ok).toBe(true);
    if (formattedSearch.ok) {
      expect(formattedSearch.text).toContain("src/a.ts:1: match line");
      expect(formattedSearch.text).toContain("truncated");
      expect(formattedSearch.text).not.toContain(`src/a.ts:${LINK_LIMITS.searchMatches + 1}:`);
    }
  });

  it("formats local link pointers and maps every denial code to the single plain sentence without host paths", () => {
    expect(formatLocalLinkFolderPointer("Review", "/Users/alice/repo")).toBe(
      "“Review” is on this computer: read its folder directly at /Users/alice/repo.",
    );
    expect(formatLocalLinkFolderPointer("Scratch", null)).toContain(
      "“Scratch” is on this computer",
    );
    expect(formatLocalLinkFolderPointer("Scratch", null)).toContain("has no folder.");

    for (const code of ["denied", "not_found", "policy", "conflict"] as const) {
      expect(linkFileErrorMessage(code)).toBe("That file cannot be read over this link.");
    }
    expect(linkFileErrorMessage("offline")).toBe(
      "The other computer is offline. A message to its chat arrives when it is back.",
    );
    expect(linkFileErrorMessage("binary")).toContain("binary");
    expect(linkFileErrorMessage("too_large")).toContain("too large");
    expect(linkFileErrorMessage("rate_limited")).toContain("Too many");
    // A refused edit can mean a full undo history, which does not clear shortly.
    expect(linkFileErrorMessage("rate_limited", true)).toBe(
      "This link's edit limit is reached, or its undo history on the other side is full.",
    );
    expect(linkFileErrorMessage("invalid")).toContain("Invalid");
  });
});
