// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<object>()),
  useAtomValue: () => true,
}));
vi.mock("~/state/use-atom-command", () => {
  const command = async () => AsyncResult.success({});
  return { useAtomCommand: () => command };
});
vi.mock("~/state/use-orchestration-command", () => ({ useOrchestrationCommand: () => vi.fn() }));
vi.mock("~/state/entities", () => ({
  useThreadShells: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
  useEnvironments: () => ({ environments: [] }),
  useConnectedEnvironmentIds: () => [],
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
}));
vi.mock("~/state/sharedChoices", () => ({
  useSharedChoices: () => ({}),
  updateSharedChoices: vi.fn(),
}));
vi.mock("./useScopedSettings", async (original) => ({
  ...(await original<object>()),
  useScopedSettings: () => ({ branchNamingMode: "static", branchNamePrefix: "zuqteam/" }),
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => vi.fn(),
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

import { OverviewActionCard } from "../overview/OverviewActionCard";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { BranchNamingSettings } from "./BranchNamingSettings";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

const environmentId = EnvironmentId.make("desk");
const form = (value: object) => (
  <ProviderSettingsForm
    definition={
      {
        settingsSchema: Schema.Struct({
          host: Schema.String.annotate({ title: "Host" }),
          gcpProject: Schema.String.annotate({ title: "GCP project" }),
          binaryPath: Schema.String.annotate({ title: "Program" }),
        }),
      } as never
    }
    value={value}
    idPrefix="form"
    variant="settings"
    onChange={vi.fn()}
  />
);

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  __resetClientSettingsPersistenceForTests();
  vi.unstubAllGlobals();
});

it.each<{ name: string; view: ReactNode; stays?: string }>([
  {
    name: "what an Overview answer offers",
    view: (
      <OverviewActionCard
        environmentId={environmentId}
        offer={{
          id: "offer" as never,
          action: "send",
          threadId: ThreadId.make("chat"),
          title: "Zuqchat",
          label: "Send",
          text: "go on",
        }}
      />
    ),
    stays: 'go on"',
  },
  { name: "a branch prefix", view: <BranchNamingSettings /> },
  { name: "a self-hosted address", view: form({ host: "https://git.zuq.internal" }) },
  { name: "a bare host", view: form({ host: "git.zuq.internal:8443" }) },
  // What is empty stays open to be filled in.
  { name: "nothing in an empty field", view: form({ gcpProject: "", host: "zuq.internal" }) },
  {
    name: "a cloud project",
    view: form({ gcpProject: "zuq-project", binaryPath: "codex" }),
    stays: "codex",
  },
])("hides $name", async ({ view, stays = "" }) => {
  const readable = () =>
    [host.textContent, ...[...host.querySelectorAll("input")].map((input) => input.value)].join();
  for (const screenRecordingPrivacy of [false, true]) {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy });
    await act(async () => root.render(<div key={String(screenRecordingPrivacy)}>{view}</div>));
    for (const input of host.querySelectorAll("input"))
      if (input.id.endsWith("gcpProject") && !/zuq|Site/i.test(input.value))
        expect([input.value, input.readOnly]).toEqual(["", false]);
    if (screenRecordingPrivacy) expect(readable()).not.toMatch(/zuq/i);
    else expect(readable()).toMatch(/zuq/i);
    expect(readable()).toContain(stays);
  }
});
