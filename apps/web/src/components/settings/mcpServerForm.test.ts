import { expect, it } from "vite-plus/test";
import { mcpFormText, readMcpForm } from "./mcpServerForm";
it("round-trips a registered OAuth client with a saved key reference", () => {
  const source = {
    url: "https://example.org/mcp",
    oauth: { clientId: "fixture", clientSecret: "{{EXAMPLE_SECRET}}" },
    headers: { Authorization: "Bearer ${TOKEN}" },
  };
  const config = readMcpForm("example", JSON.stringify(source), false);
  expect(JSON.parse(mcpFormText(config.transport))).toEqual(source);
  expect(config.enabled).toBe(false);
});
it("keeps a command server's choice to start with every chat", () => {
  const source = { command: "watcher", args: [], env: {}, eager: true };
  const { transport } = readMcpForm("example", JSON.stringify(source), true);
  expect(JSON.parse(mcpFormText(transport))).toEqual(source);
  expect(() => readMcpForm("example", '{"command":"watcher","eager":"yes"}', true)).toThrow();
});
it("says how long a name may be", () => {
  expect(() => readMcpForm("n".repeat(49), '{"command":"fake"}', true)).toThrow(/48 characters/);
  expect(readMcpForm("n".repeat(48), '{"command":"fake"}', true).enabled).toBe(true);
});
it("rejects reserved names and reports invalid credential fields without echoing them", () => {
  expect(() => readMcpForm("t3-code", '{"command":"fake"}', true)).toThrow(/reserves/);
  try {
    readMcpForm(
      "example",
      '{"url":"https://example.org","headers":{"Authorization":"fixture-plaintext"}}',
      true,
    );
  } catch (error) {
    expect(String(error)).not.toContain("fixture-plaintext");
    return;
  }
  throw new Error("Expected invalid header to be rejected");
});
