import { afterAll } from "vite-plus/test";

import { rememberProcessState } from "./processState.ts";

// Files that share a process (see sharedProcess.ts) each start with what the first one had.
// Registered before a file's own hooks, so it runs after them.
afterAll(await rememberProcessState());
