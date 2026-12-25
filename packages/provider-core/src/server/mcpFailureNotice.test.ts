import { describe, expect, it } from "vite-plus/test";

import { mcpFailureNotice } from "./mcpFailureNotice.ts";

// Recorded from the real programs against servers that fail in each way.
const RUST =
  "Send message error Transport [codex_rmcp_client::tool_list_changes::ToolListChanges<codex_rmcp_client::rmcp_client::session_expiry_transport::SessionExpiryTransport<rmcp::transport::worker::WorkerTransport<rmcp::transport::streamable_http_client::StreamableHttpClientWorker<codex_rmcp_client::http_client_adapter::StreamableHttpClientAdapter>>>>] error: ";
const codex = (error: string) =>
  `MCP client for \`docs\` failed to start: MCP startup failed: handshaking with MCP server failed: ${error}`;

describe("mcpFailureNotice", () => {
  it.each([
    [
      "MCP client for `docs` failed to start: MCP startup failed: No such file or directory (os error 2)",
      "did not start: its command is not installed on this computer.",
    ],
    ["failed: server closed", "did not start: its command stopped right away."],
    [
      "NotFound: ChildProcess.spawn (docs-mcp )",
      "did not start: its command is not installed on this computer.",
    ],
    [
      "Executable not found in $PATH: stdio",
      "did not start: its command is not installed on this computer.",
    ],
    [
      codex(
        `${RUST}Client error: unexpected server response: HTTP 401: {"error": "invalid token"}`,
      ),
      "did not start: it did not accept its key (HTTP 401).",
    ],
    [
      codex(`${RUST}Client error: unexpected server response: HTTP 500: {"error": "boom"}`),
      "did not start: it answered with an error (HTTP 500).",
    ],
    [
      codex(
        `${RUST}Client error: HTTP request failed: http/request failed: error sending request for url (http://127.0.0.1:9/mcp)`,
      ),
      "did not start: nothing answers at its address.",
    ],
    [
      codex("connection closed: initialize response: connection closed: initialize response"),
      "did not start: its command stopped right away.",
    ],
    [
      "MCP client for `docs` timed out after 30 seconds.",
      "did not start: it took too long to answer.",
    ],
    [
      "The docs MCP server is not logged in. Run `codex mcp login docs`.",
      "wants a sign-in, which SSHCode can’t open. Give it a key in Settings › Skills & tools.",
    ],
    [null, "did not start, so its tools are missing."],
  ])("says %s in plain words", (error, expected) => {
    expect(mcpFailureNotice({ name: "docs", error })).toBe(`The MCP server “docs” ${expected}`);
  });

  it("never repeats a program's text, which can hold a key", () => {
    expect(mcpFailureNotice({ name: "docs", error: "bad header Authorization: Bearer sk-1" })).toBe(
      "The MCP server “docs” did not start, so its tools are missing.",
    );
  });

  it("names the program's own sign-in for a server from its settings", () => {
    expect(
      mcpFailureNotice({ name: "docs", needsSignIn: true, signInCommand: "codex mcp login docs" }),
    ).toBe("The MCP server “docs” needs you to sign in. Run codex mcp login docs in a terminal.");
  });
});
