// @vitest-environment jsdom
import { act, Activity, startTransition, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useCommittedRef } from "./useCommittedRef";
import {
  isMarkedUnreadWhileOpen,
  useThreadVisitWatermark,
  visitDispatchDelayMs,
} from "./useThreadVisitWatermark";

it("keeps actions and the unread boundary on the visible chat during a suspended switch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const sent: string[] = [];
  const visits: string[] = [];
  const pending = new Promise<never>(() => {});
  let suspended = false;
  function Chat({ thread, visited }: { thread: string; visited: string }) {
    const target = useCommittedRef(thread);
    const { visitWatermark, lastDispatchedVisitRef } = useThreadVisitWatermark(
      thread,
      true,
      () => visited,
    );
    if (thread === "B") {
      suspended = true;
      throw pending;
    }
    return (
      <button
        onClick={() => {
          sent.push(target.current);
          if (lastDispatchedVisitRef.current !== thread) visits.push(thread);
          lastDispatchedVisitRef.current = thread;
        }}
      >
        {visitWatermark?.lastVisitedAt}
      </button>
    );
  }
  const view = (thread: string, visited: string) => (
    <Suspense fallback={null}>
      <Chat thread={thread} visited={visited} />
    </Suspense>
  );
  try {
    await act(() => root.render(view("A", "first visit")));
    host.querySelector("button")!.click();
    await act(() => startTransition(() => root.render(view("B", "other visit"))));
    expect(suspended).toBe(true);
    host.querySelector("button")!.click();
    await act(() => root.render(view("A", "server acknowledgement")));
    expect.soft(sent).toEqual(["A", "A"]);
    expect.soft(visits).toEqual(["A"]);
    expect(host.textContent).toBe("first visit");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("retains a visit across receipts and captures a fresh one after a kept pane or tab reopens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  function Probe({ visited }: { visited: string }) {
    const { visitWatermark, visible } = useThreadVisitWatermark("test", true, () => visited);
    return <span>{visible ? visitWatermark?.lastVisitedAt : "hidden"}</span>;
  }
  const show = (visited: string, hidden = false) =>
    act(async () => {
      root.render(
        <Activity mode={hidden ? "hidden" : "visible"}>
          <Probe visited={visited} />
        </Activity>,
      );
    });
  const changeVisibility = (value: DocumentVisibilityState) =>
    act(async () => {
      visibility.mockReturnValue(value);
      document.dispatchEvent(new Event("visibilitychange"));
    });
  try {
    await show("initial");
    await show("receipt");
    expect(host.textContent).toBe("initial");
    await show("receipt", true);
    await show("phone read");
    expect(host.textContent).toBe("phone read");
    await changeVisibility("hidden");
    await show("another read");
    expect(host.textContent).toBe("hidden");
    await changeVisibility("visible");
    expect(host.textContent).toBe("another read");
    await show("second receipt");
    expect(host.textContent).toBe("another read");
  } finally {
    await act(() => root.unmount());
    visibility.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("marks an unseen reply read at once, but pauses after the mark failed", () => {
  const unseen = { hasUnseenCompletion: true, elapsedMs: 0 };
  expect(visitDispatchDelayMs({ ...unseen, failed: false })).toBe(0);
  // Taking a failed mark back makes the reply unseen again: going at once would never end.
  expect(visitDispatchDelayMs({ ...unseen, failed: true })).toBe(10_000);
  expect(visitDispatchDelayMs({ ...unseen, failed: true, elapsedMs: 12_000 })).toBe(0);
  expect(
    visitDispatchDelayMs({ hasUnseenCompletion: false, failed: false, elapsedMs: 4_000 }),
  ).toBe(6_000);
});

it("leaves the open chat unread after Mark unread until a new reply or a reopen", () => {
  const completed = Date.parse("2026-12-20T10:00:00.000Z");
  // Mark unread puts the read mark one millisecond before the last reply.
  const marked = { lastVisitedAtMs: completed - 1, latestCompletedAtMs: completed };
  // This visit had read that reply, so a later pin or rename must not read it again.
  expect(isMarkedUnreadWhileOpen({ ...marked, seenCompletedAtMs: completed })).toBe(true);
  // Reopened: nothing seen yet in this visit, so opening reads it.
  expect(isMarkedUnreadWhileOpen({ ...marked, seenCompletedAtMs: null })).toBe(false);
  // A new reply landed: it is read as usual.
  expect(
    isMarkedUnreadWhileOpen({
      lastVisitedAtMs: completed - 1,
      latestCompletedAtMs: completed + 60_000,
      seenCompletedAtMs: completed,
    }),
  ).toBe(false);
});
