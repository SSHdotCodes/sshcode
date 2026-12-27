import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Preview from "./Manager.ts";
import * as ServerBrowserTabs from "./ServerBrowserTabs.ts";

const restart = Preview.make.pipe(Effect.provide(ServerBrowserTabs.layer));

const fixture = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "preview-tabs-" }),
  Sqlite.layerMemory,
).pipe(Layer.provideMerge(NodeServices.layer));

const threadId = ThreadId.make("reading");
const other = ThreadId.make("other");
const owner = "test\u0000agent";
const open = { threadId, runtime: "server", profileId: "work" } as const;
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const id of [threadId, other]) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${id}, 'project', 'Fixture', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')`;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const file = path.join(stateDir, "server-browser", "tabs-v1.json");
  return { sql, file, fs };
});

it.effect(
  "a new manager recovers server tabs in order, without replaying events or closed tabs",
  () =>
    Effect.gen(function* () {
      const { file, fs } = yield* setup;
      const before = yield* restart;
      const reader = yield* before.open({ ...open, url: "https://read.test/old" });
      const agent = yield* before.open({
        ...open,
        url: "https://work.test/",
        automationOwner: owner,
        reveal: false,
      });
      const closed = yield* before.open({ ...open, url: "https://closed.test/" });
      const blank = yield* before.open({ threadId: other, runtime: "server" });
      const target = { threadId, tabId: reader.tabId };
      const url = "https://read.test/page?n=3#there";
      yield* before.reportStatus({
        ...target,
        serverControlled: true,
        navStatus: { _tag: "Success", url, title: "Private title" },
        canGoBack: true,
        canGoForward: false,
      });
      yield* before.adjust({
        ...target,
        colorScheme: "dark",
        zoomFactor: 1.25,
        agentRecording: true,
      });
      yield* before.resize({ ...target, viewport: { _tag: "freeform", width: 900, height: 720 } });
      yield* before.requestReveal({ ...target, force: true });
      yield* before.close({ threadId, tabId: closed.tabId });
      const original = yield* before.list({ threadId });

      const after = yield* restart;
      const restored = yield* after.list({ threadId });
      expect(restored.serverEpoch).not.toBe(original.serverEpoch);
      expect(restored.sessions.map((tab) => tab.tabId)).toEqual(
        original.sessions.map((tab) => tab.tabId),
      );
      expect(restored.sessions).toContainEqual(
        expect.objectContaining({
          ...target,
          profileId: "work",
          colorScheme: "dark",
          zoomFactor: 1.25,
          viewport: { _tag: "freeform", width: 900, height: 720 },
          navStatus: expect.objectContaining({ url }),
          canGoBack: false,
          canGoForward: false,
        }),
      );
      expect(restored.sessions).toContainEqual(
        expect.objectContaining({
          tabId: agent.tabId,
          profileId: "work",
          automationOwner: owner,
          reveal: false,
        }),
      );
      expect((yield* after.list({ threadId: other })).sessions).toEqual([blank]);
      const contents = yield* fs.readFileString(file);
      expect(contents).not.toMatch(/Private title|agentRecording|revealRequest|closed\.test/);
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      yield* after.close({ threadId });
      const third = yield* restart;
      expect((yield* third.list({ threadId })).sessions).toEqual([]);
      expect((yield* third.list({ threadId: other })).sessions).toEqual([blank]);
    }).pipe(Effect.provide(fixture)),
);

it.effect("never stores throwaway tabs, credentials, one-time addresses or page contents", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* setup;
    const before = yield* restart;
    yield* before.open({ threadId, url: "https://private.test/desktop" });
    for (const profileId of ["incognito", "INCOGNITO"]) {
      yield* before.open({ ...open, profileId, url: "https://private.test/secret" });
    }
    yield* before.open({
      threadId,
      runtime: "server",
      automationOwner: "private-agent",
      url: "https://private.test/agent",
    });
    for (const url of [
      "https://private:pass@site.test/",
      "https://site.test/?X-Amz-Signature=private",
      "https://site.test/#access_token=private",
      "https://site.test/?%74oken=private",
      "https://site.test/?code=private",
      "https://site.test/api/assets/private",
      "https://site.test/callback#eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop",
      "https://site.test/invite/ghp_1234567890abcdef1234567890",
      "https://site.test/share/sk-proj-1234567890abcdef1234567890",
      "https://site.test/?jwt=private123",
      "https://site.test/?bearer=private123",
      "https://site.test/#cookie=private123",
      "https://site.test/?session_id=private123",
    ])
      yield* before.open({ ...open, url });
    const contents = yield* fs.readFileString(file);
    expect(contents).not.toMatch(/private|incognito|site\.test|ghp_|sk-proj-|eyJ/i);
    const after = yield* restart;
    const { sessions } = yield* after.list({ threadId });
    expect(sessions).toHaveLength(13);
    expect(sessions.every((tab) => tab.navStatus._tag === "Idle")).toBe(true);
  }).pipe(Effect.provide(fixture)),
);

it.effect("skips saving tabs on loading, title-only, recording, reload, and desktop events", () =>
  Effect.gen(function* () {
    const { fs } = yield* setup;
    let writes = 0;
    const countedFs = {
      ...fs,
      writeFileString: (...args: Parameters<typeof fs.writeFileString>) => {
        writes += 1;
        return fs.writeFileString(...args);
      },
    };
    const manager = yield* restart.pipe(Effect.provideService(FileSystem.FileSystem, countedFs));
    const tab = yield* manager.open({ ...open, url: "https://read.test/start" });
    const desktop = yield* manager.open({ threadId, url: "https://desktop.test/" });
    const target = { threadId, tabId: tab.tabId };
    writes = 0;
    const nextUrl = "https://read.test/next";
    // Page load cycle: request (Loading), framenavigated (Loading+shownPage), load (Success), title tick.
    yield* TestClock.adjust("10 millis");
    yield* manager.reportStatus({
      ...target,
      serverControlled: true,
      navStatus: { _tag: "Loading", url: nextUrl, title: "" },
      canGoBack: true,
      canGoForward: false,
    });
    expect(writes).toBe(0);
    yield* TestClock.adjust("10 millis");
    yield* manager.reportStatus({
      ...target,
      serverControlled: true,
      shownPage: { url: nextUrl, manual: false },
      navStatus: { _tag: "Loading", url: nextUrl, title: "Next" },
      canGoBack: true,
      canGoForward: false,
    });
    expect(writes).toBe(1);
    yield* TestClock.adjust("10 millis");
    yield* manager.reportStatus({
      ...target,
      serverControlled: true,
      shownPage: { url: nextUrl, manual: false },
      navStatus: { _tag: "Success", url: nextUrl, title: "Next" },
      canGoBack: true,
      canGoForward: false,
    });
    yield* TestClock.adjust("10 millis");
    yield* manager.reportStatus({
      ...target,
      serverControlled: true,
      shownPage: { url: nextUrl, manual: false },
      navStatus: { _tag: "Success", url: nextUrl, title: "Next - Updated" },
      canGoBack: true,
      canGoForward: false,
    });
    yield* TestClock.adjust("10 millis");
    yield* manager.reportStatus({
      ...target,
      serverControlled: true,
      navStatus: {
        _tag: "LoadFailed",
        url: "https://broken.test/",
        title: "",
        code: -2,
        description: "ERR_FAILED",
      },
      canGoBack: true,
      canGoForward: false,
    });
    yield* TestClock.adjust("10 millis");
    yield* manager.adjust({ ...target, agentRecording: true });
    yield* TestClock.adjust("10 millis");
    yield* manager.adjust({ ...target, hardReload: true });
    yield* TestClock.adjust("10 millis");
    yield* manager.close({ threadId, tabId: desktop.tabId });
    expect(writes).toBe(1);
  }).pipe(Effect.provide(fixture)),
);

it.effect("a crash before cleanup leaves no tabs for archived, deleted or missing chats", () =>
  Effect.gen(function* () {
    const { sql } = yield* setup;
    const before = yield* restart;
    for (const id of [threadId, other, ThreadId.make("missing")])
      yield* before.open({ ...open, threadId: id, url: "https://site.test/" });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = '2026-02-01' WHERE thread_id = ${threadId}`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-02-01' WHERE thread_id = ${other}`;
    const after = yield* restart;
    for (const id of [threadId, other, ThreadId.make("missing")])
      expect((yield* after.list({ threadId: id })).sessions).toEqual([]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL`;
    expect((yield* (yield* restart).list({ threadId })).sessions).toEqual([]);
  }).pipe(Effect.provide(fixture)),
);

it.effect("damaged tab data does not stop the manager or leave it unable to save", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* setup;
    yield* (yield* restart).open(open);
    for (const broken of ['{"version":1,"tabs":[', '{"version":1,"tabs":[{}]}']) {
      yield* fs.writeFileString(file, broken);
      const after = yield* restart;
      expect((yield* after.list({ threadId })).sessions).toEqual([]);
      const tab = yield* after.open(open);
      expect((yield* (yield* restart).list({ threadId })).sessions).toEqual([tab]);
    }
  }).pipe(Effect.provide(fixture)),
);

it.effect("a failed replacement cannot bring closed tabs back, and the next save retries", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* setup;
    const before = yield* restart;
    const first = yield* before.open(open);
    const second = yield* before.open(open);
    // Leave no room for the replacement at the writer's temporary path.
    yield* fs.makeDirectory(file + ".tmp");
    yield* before.close({ threadId, tabId: first.tabId });
    yield* fs.remove(file + ".tmp", { recursive: true, force: true });
    expect((yield* (yield* restart).list({ threadId })).sessions).toEqual([]);
    yield* before.adjust({ threadId, tabId: second.tabId, zoomFactor: 1.25 });
    expect((yield* (yield* restart).list({ threadId })).sessions).toMatchObject([
      { tabId: second.tabId, zoomFactor: 1.25 },
    ]);
  }).pipe(Effect.provide(fixture)),
);

it.effect("a newer file stays untouched", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* setup;
    yield* (yield* restart).open(open);
    const newer = '{"version":2,"tabs":[]}';
    yield* fs.writeFileString(file, newer);
    const after = yield* restart;
    expect((yield* after.list({ threadId })).sessions).toEqual([]);
    yield* after.open(open);
    expect(yield* fs.readFileString(file)).toBe(newer);
  }).pipe(Effect.provide(fixture)),
);
