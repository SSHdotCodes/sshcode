import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
  RuntimeRequestId,
  RunId,
  MessageId,
  OrchestrationV2ThreadShellJson,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import {
  firstScreenShellSnapshot,
  SHELL_PREVIEW_THREAD_LIMIT,
  encodeStoredShellPreview,
  decodeStoredShellPreview,
  decodeStoredShellSnapshot,
  tryFastHydrateThreadShell,
} from "./shell-cache-decoding";
import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
} from "@t3tools/client-runtime/platform";
import * as Schema from "effect/Schema";
import { homeMachineSummaries } from "../lib/thread-summaries";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";

const encodeCanonical = Schema.encodeSync(Schema.fromJsonString(StoredOrchestrationShellSnapshot));

describe("first screen shell cache", () => {
  it.effect("one running command keeps every other chat in the preview and offline list", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("active-host");
      const currentStep = {
        itemType: "command_execution",
        running: true,
        detail: "make",
        startedAt: v2ThreadShell.updatedAt,
      };
      const snapshot = {
        ...v2ShellSnapshot,
        threads: [
          { ...v2ThreadShell, pinnedAt: v2ThreadShell.createdAt },
          { ...v2ThreadShell, id: ThreadId.make("working"), currentStep },
          {
            ...v2ThreadShell,
            id: ThreadId.make("preparing"),
            currentStep: { ...currentStep, startedAt: null },
          },
        ],
      };
      const stored = { schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION, environmentId, snapshot };
      const raw = encodeCanonical(stored);
      expect(JSON.parse(raw).snapshot.threads[1].currentStep.startedAt).toBe(
        DateTime.formatIso(v2ThreadShell.updatedAt),
      );
      const full = yield* decodeStoredShellSnapshot(raw);
      const preview = yield* decodeStoredShellPreview(
        yield* encodeStoredShellPreview({
          ...stored,
          snapshot: firstScreenShellSnapshot(snapshot, environmentId),
        }),
      );
      for (const result of [full, preview]) {
        expect(result.snapshot.threads).toHaveLength(3);
        expect(result.snapshot.threads.find((t) => t.id === "working")?.currentStep).toEqual(
          currentStep,
        );
        expect(
          result.snapshot.threads.find((t) => t.id === "preparing")?.currentStep?.startedAt,
        ).toBeNull();
        expect(result.snapshot.threads.find((t) => t.id === v2ThreadShell.id)?.pinnedAt).toEqual(
          v2ThreadShell.createdAt,
        );
      }
    }),
  );

  it.effect("hydrates empty pull request lists in one pass from the full cache", () =>
    Effect.gen(function* () {
      const raw = encodeCanonical({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId: EnvironmentId.make("empty-links"),
        snapshot: { ...v2ShellSnapshot, threads: [{ ...v2ThreadShell, pullRequests: [] }] },
      });
      const stored = yield* decodeStoredShellSnapshot(raw);
      expect(stored.snapshot.threads[0]?.pullRequests).toEqual([]);
      expect(stored.snapshot.loadPullRequests).toBeUndefined();
    }),
  );

  it("excludes Models helpers from phone rows, unread and needs-you counts", () => {
    const helper = {
      ...v2ThreadShell,
      id: ThreadId.make("models:saved"),
      latestRunId: RunId.make("models-run"),
      status: "waiting" as const,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("key"),
        kind: "user_input" as const,
        createdAt: v2ThreadShell.updatedAt,
      },
      latestVisibleMessage: {
        id: MessageId.make("model-reply"),
        role: "assistant" as const,
        text: "Need a key",
        updatedAt: v2ThreadShell.updatedAt,
      },
      lastVisitedAt: DateTime.makeUnsafe(0),
    };
    const environmentId = EnvironmentId.make("models-counts");
    const baseline = firstScreenShellSnapshot(
      { ...v2ShellSnapshot, threads: [v2ThreadShell] },
      environmentId,
    );
    const preview = firstScreenShellSnapshot(
      { ...v2ShellSnapshot, threads: [helper, v2ThreadShell] },
      environmentId,
    );
    expect(preview.threads.map((thread) => thread.id)).toEqual([v2ThreadShell.id]);
    expect(preview.previewCounts).toEqual(baseline.previewCounts);
  });

  it("counts a child request on its parent without presenting the child's row", () => {
    let titleReads = 0;
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("hidden"),
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
      status: "running" as const,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("pending"),
        kind: "user_input" as const,
        createdAt: v2ThreadShell.createdAt,
      },
      get title() {
        titleReads++;
        return "Child";
      },
    };
    const preview = firstScreenShellSnapshot(
      { ...v2ShellSnapshot, threads: [v2ThreadShell, child] },
      EnvironmentId.make("preview"),
    );
    expect(preview.threads).toEqual([v2ThreadShell]);
    expect(preview.previewCounts).toMatchObject({ visibleChats: 1, needsYou: 1, pendingInput: 0 });
    expect(titleReads).toBe(0);
  });

  it("counts an actionable plan in the machine chip before and after hydration", () => {
    const environmentId = EnvironmentId.make("plans");
    const planChat = {
      ...v2ThreadShell,
      hasActionableProposedPlan: true,
      interactionMode: "plan" as const,
    };
    const preview = firstScreenShellSnapshot(
      { ...v2ShellSnapshot, threads: [planChat] },
      environmentId,
    );
    expect(preview.previewCounts?.needsYou).toBe(1);
    const live = homeMachineSummaries([presentThreadShell(environmentId, planChat)]);
    expect(live.get(environmentId)?.needsYou).toBe(1);
  });

  it.effect("stores full counts including unread and active chats outside the first 64 rows", () =>
    Effect.gen(function* () {
      const id = EnvironmentId.make("counts");
      const requests = Array.from({ length: 150 }, (_, index) => ({
        ...v2ThreadShell,
        id: ThreadId.make(`a-request-${index}`),
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(`request-${index}`),
          kind: "user_input" as const,
          createdAt: v2ThreadShell.updatedAt,
        },
      }));
      const working = Array.from({ length: 20 }, (_, index) => ({
        ...v2ThreadShell,
        id: ThreadId.make(`w-working-${index}`),
        latestRunId: RunId.make(`run-${index}`),
        status: "running" as const,
      }));
      const unread = {
        ...v2ThreadShell,
        id: ThreadId.make("z-unread"),
        lastVisitedAt: DateTime.makeUnsafe(0),
        latestVisibleMessage: {
          id: MessageId.make("reply"),
          role: "assistant" as const,
          text: "Ready",
          updatedAt: v2ThreadShell.updatedAt,
        },
      };
      const full = { ...v2ShellSnapshot, threads: [...requests, ...working, unread] };
      const preview = firstScreenShellSnapshot(full, id);
      const partial = preview.threads.map((thread) => presentThreadShell(id, thread));
      expect(homeMachineSummaries(partial).get(id)).toEqual({ needsYou: 64, unread: false });
      expect(preview.previewCounts).toEqual({
        visibleChats: 171,
        needsYou: 150,
        unread: true,
        working: 20,
        pendingInput: 150,
      });
      expect(
        homeMachineSummaries(partial, new Map([[id, preview.previewCounts!]])).get(id),
      ).toEqual({ needsYou: 150, unread: true });
      const decoded = yield* encodeStoredShellPreview({
        schemaVersion: 3,
        environmentId: id,
        snapshot: preview,
      }).pipe(Effect.flatMap(decodeStoredShellPreview));
      expect(decoded.snapshot.previewCounts).toEqual(preview.previewCounts);
      expect(full.threads).toHaveLength(171);
    }),
  );
  it("bounds startup rows and prioritizes pinned, active and recent visible chats", () => {
    const threads = Array.from({ length: 5_000 }, (_, index) => ({
      ...v2ThreadShell,
      id: ThreadId.make(`chat-${index}`),
      updatedAt: DateTime.makeUnsafe(index * 1_000),
    }));
    const pinned = { ...threads[0]!, pinnedAt: DateTime.makeUnsafe(1) };
    const working = { ...threads[1]!, status: "running" as const };
    const child = {
      ...threads[4_999]!,
      lineage: { ...v2ThreadShell.lineage, relationshipToParent: "subagent" as const },
    };
    threads[0] = pinned;
    threads[1] = working;
    threads[4_999] = child;
    const full = { ...v2ShellSnapshot, threads };
    const preview = firstScreenShellSnapshot(full, EnvironmentId.make("preview"));
    expect(preview.threads).toHaveLength(SHELL_PREVIEW_THREAD_LIMIT);
    expect(preview.threads.slice(0, 3)).toEqual([pinned, working, threads[4_998]]);
    expect(preview.threads).not.toContain(child);
    expect(full.threads).toHaveLength(5_000);
    expect(preview.snapshotSequence).toBe(full.snapshotSequence);
  });

  it.effect(
    "matches canonical schema decoding for fast-hydrated, fallback, and invalid shells",
    () =>
      Effect.gen(function* () {
        const decodeCanonical = Schema.decodeUnknownEffect(
          Schema.fromJsonString(StoredOrchestrationShellSnapshot),
        );
        const environmentId = EnvironmentId.make("decode-parity");
        const raw = encodeCanonical({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot: {
            ...v2ShellSnapshot,
            threads: [
              v2ThreadShell,
              {
                ...v2ThreadShell,
                id: ThreadId.make("thread-with-extras"),
                pinnedAt: v2ThreadShell.updatedAt,
                notificationsMuted: true,
                providerRetryAt: "2026-07-01T00:00:05.000Z",
                latestVisibleMessage: {
                  id: MessageId.make("msg-1"),
                  role: "assistant",
                  text: "Done",
                  updatedAt: v2ThreadShell.updatedAt,
                },
              },
            ],
          },
        });
        // Inject an unknown key and untrimmed id on one thread to force per-thread fallback.
        const parsed = JSON.parse(raw);
        parsed.snapshot.threads[1].unknownFutureKey = "strip-me";
        parsed.snapshot.threads[1].id = " thread-with-extras ";
        const modifiedRaw = JSON.stringify(parsed);

        const fast = yield* decodeStoredShellSnapshot(modifiedRaw);
        const canonical = yield* decodeCanonical(modifiedRaw);
        const { loadPullRequests: _deferred, ...fastSnapshot } = fast.snapshot;
        expect({ ...fast, snapshot: fastSnapshot }).toEqual(canonical);

        // Corrupt thread status still fails cleanly.
        parsed.snapshot.threads[0].status = "not-a-valid-status";
        expect((yield* Effect.result(decodeStoredShellSnapshot(JSON.stringify(parsed))))._tag).toBe(
          "Failure",
        );
      }),
  );

  it.effect("rejects invalid provider IDs and unsafe counts matching Schema", () =>
    Effect.gen(function* () {
      const codec = Schema.fromJsonString(StoredOrchestrationShellSnapshot);
      const raw = JSON.parse(
        Schema.encodeSync(codec)({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId: EnvironmentId.make("review"),
          snapshot: { ...v2ShellSnapshot, threads: [v2ThreadShell] },
        }),
      );
      for (const [field, invalid] of Object.entries({
        providerInstanceId: "invalid/provider",
        modelSelection: {
          ...raw.snapshot.threads[0].modelSelection,
          instanceId: "invalid/provider",
        },
        providerInstanceHistory: ["invalid/provider"],
        notificationsMuted: "yes",
        providerRetryAt: 5,
        itemCount: Number.MAX_SAFE_INTEGER + 1,
      })) {
        const json = JSON.stringify({
          ...raw,
          snapshot: {
            ...raw.snapshot,
            threads: [{ ...raw.snapshot.threads[0], [field]: invalid }],
          },
        });
        expect((yield* Effect.result(Schema.decodeUnknownEffect(codec)(json)))._tag).toBe(
          "Failure",
        );
        expect((yield* Effect.result(decodeStoredShellSnapshot(json)))._tag).toBe("Failure");
      }
    }),
  );

  it("titled chats and team subagents skip the slow check, wrong values do not", () => {
    const encoded = JSON.parse(
      encodeCanonical({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId: EnvironmentId.make("looks"),
        snapshot: { ...v2ShellSnapshot, threads: [v2ThreadShell] },
      }),
    ).snapshot.threads[0];
    const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const hydrate = (extra: object) => {
      const row = JSON.stringify({ ...encoded, ...extra });
      const fast = tryFastHydrateThreadShell(JSON.parse(row));
      if (fast !== null) expect(fast).toEqual(decode(JSON.parse(row)));
      return fast !== null;
    };
    const lineage = (extra: object) => ({ lineage: { ...encoded.lineage, ...extra } });
    expect(hydrate({ appearance: { titleLook: "RA" } })).toBe(true);
    expect(hydrate({ appearance: { titleLook: "RAT123" } })).toBe(true);
    expect(hydrate(lineage({ teamBoard: true, reparentGeneration: 2 }))).toBe(true);
    expect(hydrate({ appearance: { picture: { kind: "none" }, titleLook: "RA" } })).toBe(false);
    for (const wrong of [
      { appearance: { titleLook: "zz" } },
      { appearance: { titleLook: 5 } },
      { appearance: null },
      lineage({ teamBoard: "yes" }),
      lineage({ reparentGeneration: -1 }),
    ]) {
      expect(hydrate(wrong)).toBe(false);
      expect(() => decode({ ...encoded, ...wrong })).toThrow();
    }
  });
});
