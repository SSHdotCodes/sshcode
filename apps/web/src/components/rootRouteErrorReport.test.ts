import { describe, expect, it } from "vite-plus/test";

import { errorReport } from "./rootRouteErrorReport";

describe("errorReport", () => {
  it("keeps the stack and the causes, without the secrets their messages name", () => {
    const secret = "madeUp0123456789";
    const cause = {
      status: 401,
      url: `https://me:${secret}@h/x`,
      headers: { "x-api-key": secret },
    };
    const report = errorReport(
      new Error(`Request failed: OPENAI_API_KEY=${secret}`, { cause }),
      "/env/thread",
    );
    expect(report).not.toContain(secret);
    expect(report).toContain("Path: /env/thread");
    expect(report).toContain("Request failed: OPENAI_API_KEY=[REDACTED]");
    expect(report).toMatch(/\n\s+at /);
    expect(report).toContain("Caused by:");
    expect(report).toContain('"status": 401');
  });
});
