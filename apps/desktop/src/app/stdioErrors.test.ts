// @effect-diagnostics nodeBuiltinImport:off -- The test needs a real log file descriptor.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { assert, it } from "vite-plus/test";

import { handleStdioError } from "./stdioErrors.ts";

const errorWithCode = (code: string, errno?: number) =>
  Object.assign(new Error(code), { code, errno });
const EDQUOT_ERRNO = NodeOS.constants.errno.EDQUOT;

// A closed launch terminal reports EIO; -1 stands for its revoked descriptor.
it.each(["EPIPE", "ENOSPC", "EIO"])("ignores %s on console output", (code) => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode(code), -1));
});

// Node reports EDQUOT as UNKNOWN because libuv has no name for it.
it.skipIf(EDQUOT_ERRNO === undefined)("ignores EDQUOT on console output", () => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode("UNKNOWN", -(EDQUOT_ERRNO ?? 0)), -1));
});

it("rethrows other console output errors", () => {
  const log = NodeFS.openSync(new URL(import.meta.url), "r");
  try {
    // In a log file EIO is a real disk error.
    assert.throws(() => handleStdioError(errorWithCode("EIO"), log), "EIO");
    assert.throws(() => handleStdioError(errorWithCode("UNKNOWN", -5), log), "UNKNOWN");
  } finally {
    NodeFS.closeSync(log);
  }
});
