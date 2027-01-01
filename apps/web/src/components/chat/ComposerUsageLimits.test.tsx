import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ hideNames: false }));

vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => state.hideNames,
}));

vi.mock("../usage/UsageLimits", () => ({
  LimitWindows: () => null,
  ResetCredits: () => null,
}));

vi.mock("./ComposerBanner", () => ({
  ComposerBanner: {
    Scroll: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Body: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  },
}));

vi.mock("../settings/RedactedSensitiveText", () => ({
  RedactedSensitiveText: ({ value }: { value: string }) => <span>{value}</span>,
}));

import { usageLimitsBannerItem } from "./ComposerUsageLimits";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.hideNames = false;
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

function makeReport(accounts: UsageLimitsReport["accounts"]): UsageLimitsReport {
  return {
    createdAt: "2027-01-01T00:00:00.000Z",
    accounts,
    notices: [],
  };
}

describe("usageLimitsBannerItem", () => {
  it("hides custom account names and emails in the /usage-limits banner during screen recording privacy", async () => {
    state.hideNames = true;
    const report = makeReport([
      {
        id: "claude-work",
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claude-work"),
        displayName: "ZuqWorkUltra",
        label: "ZuqWorkUltra",
        plan: "Max",
        limits: { checkedAt: "2027-01-01T00:00:00.000Z", windows: [] },
      },
      {
        id: "codex-email",
        driver: ProviderDriverKind.make("codex"),
        label: "zuqperson@example.com",
        limits: { checkedAt: "2027-01-01T00:00:00.000Z", windows: [] },
      },
    ]);

    const item = usageLimitsBannerItem("limits-1", report, EnvironmentId.make("primary"), vi.fn());

    await act(async () => {
      renderer = create(
        <div>
          <div data-desc>{item.description}</div>
          <div data-body>{item.children}</div>
        </div>,
      );
    });

    const text = JSON.stringify(renderer!.toJSON());
    expect(text).not.toContain("ZuqWorkUltra");
    expect(text).not.toContain("zuqperson@example.com");
    expect(text).toContain("Account");
  });
});
