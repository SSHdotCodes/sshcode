import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { RunId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";

const decodeUpdate = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);

describe("ThreadMetadataMcpUpdateInput", () => {
  it("requires an actionable model target and keeps the explicit user request separate", () => {
    const option = { id: "reasoningEffort", value: "xhigh" };
    for (const options of [[option], { reasoningEffort: "xhigh" }]) {
      const decoded = decodeUpdate({
        action: "set_model",
        threadId: "task-1",
        target: { options, userNamedModel: true },
      });
      assert.deepEqual(decoded.target, { options: [option], userNamedModel: true });
    }
    const target = { model: "gpt-6-astra", providerInstanceId: ProviderInstanceId.make("codex") };
    assert.deepEqual(decodeUpdate({ action: "set_model", target }).target, target);
    for (const invalid of [
      undefined,
      {},
      { userNamedModel: true },
      { options: {} },
      { options: { effort: 1 } },
      { model: "m", userNamedModel: "true" },
    ]) {
      assert.throws(() => decodeUpdate({ action: "set_model", target: invalid }));
    }
    assert.throws(() => decodeUpdate({ action: "set_model", target, title: "extra" }));
    assert.throws(() => decodeUpdate({ action: "set_model", target, runId: "r" }));
    assert.throws(() => decodeUpdate({ action: "settle", target }));
    const modelPick = { model: target.model, pickedAt: 100 };
    // MCP refuses unknown properties. Non-strict internal decoders must also
    // never retain an owner pick, including when the user asked for the edit.
    const request = { action: "set_model", target: { ...target, userNamedModel: true } } as const;
    for (const forged of [
      { ...request, modelPick },
      { ...request, target: { ...request.target, modelPick } },
    ]) {
      assert.throws(() => decodeUpdate(forged, { onExcessProperty: "error" }));
      assert.deepEqual(decodeUpdate(forged), request);
    }
  });

  it("validates sender-owned queue controls and pagination", () => {
    const runId = RunId.make("sender-run");
    assert.deepEqual(decodeUpdate({ action: "list_queued", cursor: 0 }), {
      action: "list_queued",
      cursor: 0,
    });
    for (const action of ["steer_queued", "cancel_queued"] as const) {
      assert.deepEqual(decodeUpdate({ action, runId }), { action, runId });
      assert.throws(() => decodeUpdate({ action }));
      assert.throws(() => decodeUpdate({ action, runId, cursor: 1 }));
    }
    assert.throws(() => decodeUpdate({ action: "list_queued", runId }));
    assert.throws(() => decodeUpdate({ action: "list_queued", cursor: -1 }));
  });
  it("decodes each metadata action with only its required fields", () => {
    assert.deepEqual(decodeUpdate({ action: "rename", title: "Release follow-up" }), {
      action: "rename",
      title: "Release follow-up",
    });
    assert.deepEqual(decodeUpdate({ action: "regenerate_title" }), {
      action: "regenerate_title",
    });
    assert.deepEqual(
      decodeUpdate({
        action: "link_pull_request",
        pullRequest: {
          repository: "pingdotgg/t3code",
          number: 8689,
          url: "https://github.com/pingdotgg/t3code/pull/8689",
        },
      }),
      {
        action: "link_pull_request",
        pullRequest: {
          repository: "pingdotgg/t3code",
          number: 8689,
          url: "https://github.com/pingdotgg/t3code/pull/8689",
        },
      },
    );
    assert.deepEqual(decodeUpdate({ action: "unlink_pull_request" }), {
      action: "unlink_pull_request",
    });
    assert.deepEqual(decodeUpdate({ action: "cancel_queued", runId: "run:queued" }), {
      action: "cancel_queued",
      runId: RunId.make("run:queued"),
    });
  });

  it("rejects missing action data and fields from another action", () => {
    assert.throws(() => decodeUpdate({ action: "rename" }));
    assert.throws(() => decodeUpdate({ action: "regenerate_title", title: "Not allowed" }));
    assert.throws(() => decodeUpdate({ action: "link_pull_request" }));
    assert.throws(() => decodeUpdate({ action: "cancel_queued" }));
    assert.throws(() => decodeUpdate({ action: "settle", runId: "run:queued" }));
    assert.throws(() =>
      decodeUpdate({
        action: "unlink_pull_request",
        pullRequest: {
          repository: "pingdotgg/t3code",
          number: 8689,
          url: "https://github.com/pingdotgg/t3code/pull/8689",
        },
      }),
    );
  });

  it("rejects unknown actions", () => {
    assert.throws(() => decodeUpdate({ action: "move_workspace" }));
  });

  it("rejects malformed client request ids without normalizing valid keys", () => {
    const validKey = "metadata-\ud83d\ude80-1";
    assert.equal(
      decodeUpdate({ action: "regenerate_title", clientRequestId: validKey }).clientRequestId,
      validKey,
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\ud800" }),
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\udc00" }),
    );
  });

  it("accepts HTTP(S) pull request URLs and rejects other or malformed URLs", () => {
    assert.deepEqual(
      decodeUpdate({
        action: "link_pull_request",
        pullRequest: {
          repository: "engineering/t3code",
          number: 42,
          url: "https://git.corp.example/engineering/t3code/pulls/42",
        },
      }).pullRequest,
      {
        repository: "engineering/t3code",
        number: 42,
        url: "https://git.corp.example/engineering/t3code/pulls/42",
      },
    );

    for (const url of ["not a URL", "javascript:alert(1)", "file:///tmp/pull-request"]) {
      assert.throws(() =>
        decodeUpdate({
          action: "link_pull_request",
          pullRequest: { repository: "pingdotgg/t3code", number: 8690, url },
        }),
      );
    }
  });
});
