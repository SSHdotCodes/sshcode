import { it, vi } from "vite-plus/test";

import { rememberProcessState } from "./processState.ts";

// Most single-file checks only need the module under test.
vi.mock("@t3tools/contracts", () => {
  throw new Error("A first file has no server state to reset");
});

it("starts and finishes one shared file without loading server schemas", async () => {
  const restore = await rememberProcessState();
  restore();
});
