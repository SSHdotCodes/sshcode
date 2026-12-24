import { afterEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("keeps the app usable when storage is full", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const localStorage = createMemoryStorage();
  localStorage.setItem = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  const { useSplitChatStore } = await import("../splitChatStore");
  const { useRecoveredQueuedEdits } = await import("../components/chat/recoveredQueuedEdits");

  const ratio = useSplitChatStore.getState().setRatio;
  expect(() => ratio(0.4)).not.toThrow();
  const put = useRecoveredQueuedEdits.getState().put;
  expect(() => put({ draftId: "draft" } as Parameters<typeof put>[0])).not.toThrow();
  expect(useRecoveredQueuedEdits.getState().entries).toHaveProperty("draft");
});
