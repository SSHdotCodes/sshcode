import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

// The connection platform acquires environment-owned cleanup during cold start.
// Its outbox must be usable before the connection runtime has been constructed.
vi.mock("../connection/runtime", () => {
  throw new Error("Connection runtime is still initializing");
});
vi.mock("./pending-sends", () => ({ pendingSends: {} }));
vi.mock("./thread-outbox-storage", () => ({ expoThreadOutboxStorage: {} }));

it("loads the durable outbox while the connection platform is initializing", async () => {
  const { threadOutboxManager } = await import("./thread-outbox");
  expect(threadOutboxManager.queuedMessagesByThreadKeyAtom).toBeDefined();
});
