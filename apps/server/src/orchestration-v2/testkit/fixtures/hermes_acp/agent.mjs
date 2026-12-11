// @effect-diagnostics nodeBuiltinImport:off - The fixture speaks ACP over stdio.
// updates.json was produced by the installed Hermes ACP tool, plan, message and permission
// emitters with scratch values for paths, command output and text from the reported chat shapes.
import * as NodeReadline from "node:readline";
import updates from "./updates.json" with { type: "json" };

const sessionId = `hermes-fixture-${process.pid}`;
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const report = (update) => send({ method: "session/update", params: { sessionId, update } });
const finish = (id, stopReason) => send({ id, result: { stopReason } });
const request = (id, permission) =>
  send({ id, method: "session/request_permission", params: { sessionId, ...permission } });

let promptId;
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "hermes-agent", version: "fixture" },
        agentCapabilities: { loadSession: true },
      },
    });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId,
        models: {
          currentModelId: "default",
          availableModels: [{ modelId: "default", name: "Fixture model" }],
        },
      },
    });
  } else if (method === "session/load") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    promptId = id;
    const text = params.prompt
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text.includes("fixture:cancel")) {
      report(updates.beforeCancel);
    } else if (text.includes("fixture:tool-kinds")) {
      updates.toolKinds.forEach(report);
      finish(id, "end_turn");
    } else if (text.includes("fixture:error")) {
      send({ id, error: { code: -32603, message: "Hermes fixture model unavailable" } });
    } else {
      updates.beforePermission.forEach(report);
      request("edit", updates.editPermission);
    }
  } else if (id === "edit") {
    if (result?.outcome?.optionId === "allow_once") {
      updates.afterPermission.forEach(report);
      request("command", updates.commandPermission);
    } else {
      report({ ...updates.afterPermission[0], status: "failed" });
      report({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-edit",
        status: "failed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Edit approval denied by ACP client; file was not modified.",
            },
          },
        ],
      });
      finish(promptId, "end_turn");
    }
  } else if (id === "command") {
    if (result?.outcome?.outcome === "selected" && result.outcome.optionId?.startsWith("allow_")) {
      updates.afterCommandPermission.forEach(report);
    }
    finish(promptId, "end_turn");
  } else if (method === "session/cancel") {
    report(updates.afterCancel);
    finish(promptId, "cancelled");
  } else if (method && id !== undefined) {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
