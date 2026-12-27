import { vi } from "vite-plus/test";

// Resetting the modules for another window must recreate the stores. The wire schemas
// have no window state. Let Vitest keep the real definitions across vi.resetModules().
vi.mock(import("@t3tools/contracts"), (load) => load());
vi.mock(import("@t3tools/contracts/settings"), (load) => load());
