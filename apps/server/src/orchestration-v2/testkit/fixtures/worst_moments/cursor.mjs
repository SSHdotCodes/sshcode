/**
 * Cursor's SDK, which runs inside the server: it has no output to garble and no program to kill.
 * Shapes recorded from it (`simple`, `tool_call_read_only`).
 */
import * as NodeCrypto from "node:crypto";
import { playTurn } from "./moments.mjs";

const model = { id: "composer-2.5" };
const errors = {
  "signed-out": () =>
    Object.assign(new Error("Invalid API key. Sign in again."), { name: "AuthenticationError" }),
  offline: () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND api2.cursor.sh"), {
        code: "ENOTFOUND",
      }),
    }),
  "disk-full": () =>
    Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }),
};

/** The made-up key is the home of its account, since all of them share this process. */
const makeAgent = (agentId, home) => ({
  agentId,
  close: () => {},
  send: async (message, { onDelta }) => {
    const id = `run-${NodeCrypto.randomUUID()}`;
    let stop;
    const result = Promise.withResolvers();
    const ended = (status) => ({ id, requestId: id, status, model, durationMs: 1 });
    const tell = (update) => onDelta({ update });
    const tool = async () => {
      const callId = `tool_${NodeCrypto.randomUUID()}`;
      const toolCall = { type: "shell", args: { command: "pnpm build", timeout: 45000 } };
      await tell({ type: "tool-call-started", callId, modelCallId: callId, toolCall });
      return { callId, toolCall };
    };
    const agent = {
      session: agentId,
      say: (text) => tell({ type: "text-delta", text }),
      command: tool,
      output: async (stdout) => {
        const { callId, toolCall } = await tool();
        const value = { exitCode: 0, signal: "", stdout, stderr: "", executionTime: 1 };
        await tell({
          type: "tool-call-completed",
          callId,
          modelCallId: callId,
          toolCall: { ...toolCall, result: { status: "success", value } },
        });
      },
      fail: async (kind) => result.resolve(errors[kind]()),
      end: async () => {
        await tell({ type: "turn-ended", usage: { inputTokens: 10, outputTokens: 5 } });
        result.resolve(ended("finished"));
      },
      stopped: new Promise((resolve) => (stop = resolve)),
    };
    void playTurn(typeof message === "string" ? message : message.text, agent, home);
    return {
      id,
      agentId,
      // The program may fail before send returns the handle. Only wait rejects.
      wait: async () => {
        const outcome = await result.promise;
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
      cancel: async () => {
        result.resolve(ended("cancelled"));
        stop();
      },
    };
  },
});

class CursorSdkError extends Error {}

/** What `cursorSdk()` and `cursorSdkSqlite()` give, as far as SSHCode asks for it. */
export const cursorSdk = () => ({
  Agent: {
    create: async ({ apiKey }) => makeAgent(`agent-${NodeCrypto.randomUUID()}`, apiKey),
    resume: async (agentId, { apiKey }) => makeAgent(agentId, apiKey),
    listRuns: async () => ({ items: [] }),
    messages: { list: async () => [] },
  },
  createAgentPlatform: async () => ({ prewarmLocalWorkspace: async () => async () => {} }),
  Cursor: {
    me: async () => ({ apiKeyName: "made up", userEmail: "made-up@example.com" }),
    models: { list: async () => [{ ...model, displayName: "Composer" }] },
  },
  CursorSdkError,
  AuthenticationError: class extends CursorSdkError {},
});
export const cursorSdkSqlite = () => ({ SqliteLocalAgentStore: { open: async () => ({}) } });
