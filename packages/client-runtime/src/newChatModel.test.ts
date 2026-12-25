import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { matchNewTaskModelOnComputer, resolveDraftComputerModel } from "./newChatModel.ts";

const codex = ProviderInstanceId.make("codex");
const work = ProviderInstanceId.make("codex_work");
const claude = ProviderInstanceId.make("claudeAgent");

/** `gone`: the provider refused the model on this account, and the server remembered it. */
function provider(instanceId: ProviderInstanceId, gone = false) {
  const model = instanceId === claude ? "opus" : "gpt";
  return {
    instanceId,
    driver: instanceId === claude ? "claudeAgent" : "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      {
        slug: model,
        name: model,
        isCustom: false,
        isDefault: true,
        capabilities: null,
        ...(gone ? { isLegacy: true, unavailableReason: "The model gpt does not exist." } : {}),
      },
    ],
  } as unknown as ServerProvider;
}

const config = (...providers: ServerProvider[]) => ({
  providers,
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [work]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
    },
  },
});

describe("a chat's model on another computer", () => {
  const selection = { instanceId: codex, model: "gpt" };

  it("takes another account when the provider refused the model on this one", () => {
    expect(
      matchNewTaskModelOnComputer(
        config(provider(codex, true), provider(work)),
        null,
        selection,
        "codex",
      ),
    ).toEqual({ instanceId: work, model: "gpt" });
  });

  it("falls back when no account there can run the model", () => {
    const usual = { selection: { instanceId: claude, model: "opus" }, driver: "claudeAgent" };
    expect(
      resolveDraftComputerModel(
        config(provider(codex, true), provider(claude)),
        null,
        selection,
        "codex",
        null,
        [{ selection, driver: "codex" }, usual],
      ),
    ).toEqual({ kind: "fallback", selection: usual.selection });
  });

  it("passes over a usual model whose program does not start there", () => {
    const usual = [
      { selection: { instanceId: claude, model: "opus" }, driver: "claudeAgent" },
      { selection, driver: "codex" },
    ];
    const modelWith = (claudeState: Partial<ServerProvider>) =>
      resolveDraftComputerModel(
        config({ ...provider(claude), ...claudeState }, provider(codex)),
        null,
        { instanceId: ProviderInstanceId.make("cursor"), model: "composer" },
        "cursor",
        null,
        usual,
      ).selection;
    expect(modelWith({ status: "error", auth: { status: "unknown" } })).toEqual(selection);
    // Only the check took too long; it is asked again.
    expect(modelWith({ status: "error", refreshing: true })).toEqual(usual[0]!.selection);
  });
});
