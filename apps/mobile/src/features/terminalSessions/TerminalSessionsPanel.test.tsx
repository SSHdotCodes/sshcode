// @vitest-environment jsdom
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ hideNames: false }));
const Box = vi.hoisted(() => (props: { children?: ReactNode; accessibilityLabel?: string }) => (
  <div aria-label={props.accessibilityLabel}>{props.children}</div>
));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) =>
    atom === "catalog"
      ? { entries: new Map() }
      : new Map([
          [
            "mac",
            { environment: { label: "Fixture Mac", capabilities: { claudeRemoteControl: true } } },
          ],
        ]),
}));
vi.mock("react-native", () => ({ Pressable: Box, ScrollView: Box, View: Box }));
vi.mock("../../components/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/AppText", () => ({ AppText: Box }));
vi.mock("../../components/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: "catalog" },
}));
vi.mock("../../state/claudeRc", () => ({ claudeRcEnvironment: { sessions: () => "sessions" } }));
vi.mock("../../state/environment-labels", () => ({ useEnvironmentDisplayLabel: () => null }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: [{ id: "cse_1", title: "Review the login", working: false, updatedAt: "" }],
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: "configs" }));
vi.mock("../../state/use-privacy-mode", () => ({
  usePrivacyLabel:
    () =>
    (...label: [Parameters<typeof privacyLabel>[1], string, string]) =>
      privacyLabel(state.hideNames, ...label),
}));

import { TerminalSessionsPanel } from "./TerminalSessionsPanel";

afterEach(() => vi.unstubAllGlobals());

it("lists sessions without their names and their computer's while names are hidden", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = () =>
    act(() =>
      root.render(
        <TerminalSessionsPanel
          environments={[
            { environmentId: EnvironmentId.make("mac"), connectionState: "connected" },
          ]}
          selectedMachineId={null}
          searchQuery=""
        />,
      ),
    );
  show();
  expect(host.innerHTML).toMatch(/Review the login.*Fixture Mac/);
  state.hideNames = true;
  show();
  expect(host.innerHTML).toMatch(/Chat \w+.*Computer \w+/);
  expect(host.innerHTML).not.toMatch(/Review the login|Fixture Mac/);
  act(() => root.unmount());
});
