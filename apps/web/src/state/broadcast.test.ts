import type { Broadcast, BroadcastResult } from "@t3tools/client-runtime/broadcast";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const toasts = vi.hoisted(() => ({ add: vi.fn(() => "toast"), close: vi.fn() }));
vi.mock("../components/ui/toast", async (load) => ({
  ...(await load<typeof import("../components/ui/toast")>()),
  toastManager: toasts,
}));

import {
  broadcastDraft,
  closeBroadcast,
  openBroadcast,
  openMessageToChats,
  runBroadcast,
  setBroadcastDraft,
  useBroadcastRequest,
} from "./broadcast";

const lead = { environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("lead") };
const target = { key: "a", title: "Fix login" } as BroadcastResult["finished"][number];
const titleOf = ({ title }: { readonly title: string }) => title;
const failed: BroadcastResult = {
  sent: 1,
  finished: [],
  failed: [{ target, reason: "Tower is not connected." }],
};

/** A broadcast whose runs end when the test says so. */
function broadcast() {
  const ends: Array<(result: BroadcastResult) => void> = [];
  const run = vi.fn(() => new Promise<BroadcastResult>((resolve) => ends.push(resolve)));
  return { text: "Save your work", run, end: (result: BroadcastResult) => ends.shift()!(result) };
}
const request = () => useBroadcastRequest.getState().request;

describe("runBroadcast", () => {
  beforeEach(() => {
    toasts.add.mockClear();
    closeBroadcast();
    setBroadcastDraft(null, "");
  });

  it("sends once on a double click, then closes and says how many got it", async () => {
    openBroadcast(null);
    setBroadcastDraft(null, "Save your work");
    const first = broadcast();
    const second = broadcast();
    const running = runBroadcast(first, titleOf);
    // The second click makes its own broadcast before the dialog has redrawn.
    await runBroadcast(second, titleOf);
    expect(second.run).not.toHaveBeenCalled();
    first.end({ sent: 17, finished: [target], failed: [] });
    await running;
    expect(request()).toBeNull();
    expect(broadcastDraft(null)).toBe("");
    expect(toasts.add).toHaveBeenCalledExactlyOnceWith({
      type: "success",
      title: "Sent to 17",
      description: "Skipped “Fix login”: it had finished.",
    });
    // A click that lands after that has no dialog left to send from.
    await runBroadcast(broadcast() satisfies Broadcast, titleOf);
    expect(first.run).toHaveBeenCalledOnce();
  });

  it("stays open with the failures and tries the same broadcast again", async () => {
    openBroadcast(lead);
    const sending = broadcast();
    const running = runBroadcast(sending, titleOf);
    expect(request()?.run?.result).toBeNull();
    sending.end(failed);
    await running;
    expect(request()).toEqual({ lead, run: { broadcast: sending, result: failed } });
    expect(toasts.add).not.toHaveBeenCalled();
    const again = runBroadcast(sending, titleOf);
    await runBroadcast(sending, titleOf);
    expect(sending.run).toHaveBeenCalledTimes(2);
    sending.end({ sent: 2, finished: [], failed: [] });
    await again;
    expect(request()).toBeNull();
    expect(toasts.add).toHaveBeenCalledExactlyOnceWith({ type: "success", title: "Sent to 2" });
  });

  it("brings the failures back when the dialog was closed meanwhile", async () => {
    openBroadcast(null);
    const sending = broadcast();
    const running = runBroadcast(sending, titleOf);
    closeBroadcast();
    sending.end(failed);
    await running;
    expect(request()).toBeNull();
    const [[toast]] = toasts.add.mock.calls as unknown as [
      [{ title: string; actionProps: { onClick: () => void } }],
    ];
    expect(toast.title).toBe("1 of 2 may not have your message");
    toast.actionProps.onClick();
    expect(request()?.run?.result).toBe(failed);
  });

  it("keeps the words when everyone had finished", async () => {
    openBroadcast(lead);
    setBroadcastDraft(lead, "Use the staging key");
    const sending = broadcast();
    const running = runBroadcast(sending, titleOf);
    sending.end({ sent: 0, finished: [target], failed: [] });
    await running;
    expect(broadcastDraft(lead)).toBe("Use the staging key");
    expect(toasts.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "info", title: "Nothing sent" }),
    );
  });

  it("bumps the dialog session when another selection or failure toast replaces an open dialog", async () => {
    const firstChats = [lead];
    const otherChats = [{ environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("b") }];
    openMessageToChats(firstChats);
    const firstSession = useBroadcastRequest.getState().sessionId;
    const sending = broadcast();
    const running = runBroadcast(sending, titleOf);
    expect(useBroadcastRequest.getState().sessionId).toBe(firstSession);
    closeBroadcast();
    openMessageToChats(otherChats);
    const otherSession = useBroadcastRequest.getState().sessionId;
    expect(otherSession).toBeGreaterThan(firstSession);
    sending.end(failed);
    await running;
    const [[toast]] = toasts.add.mock.calls as unknown as [
      [{ actionProps: { onClick: () => void } }],
    ];
    toast.actionProps.onClick();
    expect(useBroadcastRequest.getState().sessionId).toBeGreaterThan(otherSession);
    expect(request()?.chats).toBe(firstChats);
  });
});
