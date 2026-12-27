import { describe, expect, it } from "@effect/vitest";
import type { ProviderOptionChoice, SelectProviderOptionDescriptor } from "@t3tools/contracts";
import {
  acpApprovalModes,
  acpSpeedChoices,
  acpSpeedIcon,
  acpWorkModeDescriptor,
} from "./acpComposer.ts";

const select = (
  id: string,
  options: ReadonlyArray<ProviderOptionChoice>,
  currentValue: string,
): SelectProviderOptionDescriptor => ({ id, label: id, type: "select", options, currentValue });

describe("ACP composer options", () => {
  it("keeps Devin Ask and Plan in work modes and retains the approval choice descriptions", () => {
    const code = { id: "code", label: "Code", description: "Write and edit code" };
    const smart = { id: "smart", label: "Smart", description: "Auto-approve safe actions" };
    const ask = { id: "ask", label: "Ask" };
    const plan = { id: "plan", label: "Plan" };
    const bypass = { id: "bypassPermissions", label: "Bypass Permissions" };
    const modes = acpApprovalModes(select("mode", [code, smart, ask, plan, bypass], "smart"));

    expect(modes?.approvals).toEqual({
      "approval-required": code,
      auto: smart,
      "full-access": bypass,
    });
    expect(modes?.workModes).toEqual([code, ask, plan]);
    expect(acpWorkModeDescriptor(modes!, "default").currentValue).toBe("code");
    expect(acpWorkModeDescriptor(modes!, "plan").currentValue).toBe("plan");
  });

  it("hides Plan when planModeEnabled is off and keeps currentValue in sync with interactionMode", () => {
    const supervised = { id: "default", label: "Default" };
    const plan = { id: "plan", label: "Plan" };
    const ask = { id: "ask", label: "Ask" };
    const bypass = { id: "bypassPermissions", label: "Bypass Permissions" };

    // Stale provider option `mode=plan` while thread interactionMode is still "default".
    const stalePlanModes = acpApprovalModes(select("mode", [supervised, plan, bypass], "plan"))!;
    const hiddenPlan = acpWorkModeDescriptor(stalePlanModes, "default", {
      planModeEnabled: false,
    });
    expect(hiddenPlan.options).toEqual([supervised]);
    expect(hiddenPlan.currentValue).toBe("default");

    // Even with planModeEnabled on, default interactionMode must not display Plan as active.
    const syncedDefault = acpWorkModeDescriptor(stalePlanModes, "default", {
      planModeEnabled: true,
    });
    expect(syncedDefault.options).toEqual([supervised, plan]);
    expect(syncedDefault.currentValue).toBe("default");

    // Non-plan work modes (e.g. Ask) stay available when planModeEnabled is off.
    const multiModes = acpApprovalModes(select("mode", [supervised, ask, plan, bypass], "ask"))!;
    const withoutPlan = acpWorkModeDescriptor(multiModes, "default", {
      planModeEnabled: false,
    });
    expect(withoutPlan.options).toEqual([supervised, ask]);
    expect(withoutPlan.currentValue).toBe("ask");
    expect(acpWorkModeDescriptor(multiModes, "plan", { planModeEnabled: false }).currentValue).toBe(
      "ask",
    );
  });

  it("maps an opaque mode id and mixed-case approval values without a provider name", () => {
    const choices = [
      { id: "one", label: "Default" },
      { id: "auto_edit", label: "Auto Edit" },
      { id: "YOLO", label: "YOLO" },
    ];
    const modes = acpApprovalModes({
      ...select("config-42", choices, "one"),
      acpSessionMode: true,
    });
    expect(modes?.approvals).toEqual({
      "approval-required": choices[0],
      auto: choices[1],
      "full-access": choices[2],
    });
    expect(modes?.workModes).toEqual([choices[0]]);
  });

  it("gives Hermes Full access as Don't Ask, and only Hermes", () => {
    const ask = { id: "ask", label: "Default" };
    const workspace = { id: "workspace_session", label: "Accept Edits" };
    const session = { id: "session", label: "Don't Ask" };
    const hermes = acpApprovalModes({
      ...select("edit_approval_policy", [ask, workspace, session], "ask"),
      acpSessionMode: true,
    });
    expect(hermes?.approvals).toEqual({
      "approval-required": ask,
      auto: workspace,
      "full-access": session,
    });
    const other = acpApprovalModes({
      ...select("mode", [ask, workspace, session], "ask"),
      acpSessionMode: true,
    });
    expect(other?.approvals["full-access"]).toBeUndefined();
  });

  it("leaves ordinary code, ask, and architect modes intact", () => {
    const choices = ["code", "ask", "architect"].map((id) => ({ id, label: id }));
    expect(acpApprovalModes(select("_t3/session-mode", choices, "code"))).toBeNull();
  });

  it("does not interpret reasoning or unrelated config as an approval scale", () => {
    const choices = ["default", "auto", "yolo"].map((id) => ({ id, label: id }));
    expect(acpApprovalModes(select("strategy", choices, "default"))).toBeNull();
    expect(
      acpApprovalModes({ ...select("mode", choices, "default"), role: "reasoning" }),
    ).toBeNull();
  });

  it("retains native speed values and maps Lightning and Ultrafast to the ultrafast bolt", () => {
    const normal = { id: "regular", label: "Standard" };
    const lightning = { id: "fast", label: "Lightning" };
    const fast = { id: "quick", label: "Fast" };
    const descriptor = select("inference_speed", [normal, lightning, fast], "regular");
    expect(acpSpeedChoices(descriptor)).toEqual({ off: normal, on: lightning });
    expect(acpSpeedIcon(lightning)).toBe("ultrafast");
    expect(acpSpeedIcon({ id: "fast", label: "Ultrafast" })).toBe("ultrafast");
    expect(acpSpeedIcon(fast)).toBe("fast");
    expect(acpSpeedChoices(select("reasoning", [normal, lightning], "regular"))).toBeNull();
  });
});
