// @vitest-environment jsdom
import { act, createContext, type ComponentType, type ReactNode } from "react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ThreadId,
  ProviderInstanceId,
  type ModelSelection,
  type RuntimeMode,
  type ServerConfig,
} from "@t3tools/contracts";
import type { ModelOption } from "../../lib/modelOptions";
import { ThreadSettingsPickerScreen } from "./ThreadSettingsSheet";
import { makeRawThreadShell } from "../../test-fixtures";
import { setStickyComposerModelSelection } from "../../state/use-composer-drafts";
import { useThreadModelPick } from "../../state/use-thread-model-pick";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: 26 },
  RefreshControl: () => null,
  StyleSheet: { hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    onPress?: () => void;
  }) => (
    <button
      aria-label={accessibilityLabel}
      role={accessibilityRole}
      aria-checked={accessibilityState?.checked}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("@legendapp/list/reanimated", () => ({
  AnimatedLegendList: ({
    data,
    renderItem,
    ListHeaderComponent,
  }: {
    data: { key: string }[];
    renderItem: (props: { item: { key: string } }) => ReactNode;
    ListHeaderComponent: ReactNode;
  }) => (
    <>
      {ListHeaderComponent}
      {data.map((item) => renderItem({ item }))}
    </>
  ),
}));
vi.mock("react-native-reanimated", () => {
  const transition = { duration: () => undefined };
  return {
    default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
    LinearTransition: transition,
    FadeIn: transition,
    FadeOut: transition,
  };
});
vi.mock("../../native/createV5StackNavigator", () => ({
  createV5StackNavigator: () => ({
    Navigator: ({ children }: { children: ReactNode }) => children,
    Screen: ({ name, component: Screen }: { name: string; component: ComponentType }) =>
      name === "ThreadSettingsModels" ? <Screen /> : null,
  }),
}));
vi.mock("../../native/StackHeader", () => ({
  nativeHeaderScrollEdgeEffects: () => undefined,
  NativeStackScreenOptions: () => null,
  SELF_INSET_SCREEN_OPTIONS: {},
  NativeHeaderToolbar: Object.assign(({ children }: { children: ReactNode }) => children, {
    Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
      <button onClick={onPress}>{label}</button>
    ),
  }),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
// Prior model picks otherwise persist across sheets even when SQLite starts empty.
vi.mock("./modelMakerCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./modelMakerCatalog")>()),
  readModelRouteMemory: () => ({}),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync: vi.fn() },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeSheetSearchPlacement: () => "bottom-toolbar",
}));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/MaterialScreenContent", () => ({
  MaterialScreenContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/use-composer-drafts", () => ({
  setStickyComposerModelSelection: vi.fn(),
  modelOptionMemoryAtom: Atom.make({}),
  schedulePersistComposerState: vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    updateMetadata: (command: Parameters<typeof publish>[0]) => publish(command),
    setInteractionMode: vi.fn(),
    setRuntimeMode: (input: unknown) => publishRuntime(input),
  },
  environmentThreadShells: { threadShellAtom: () => shellAtom, threadShellsAtom: Atom.make([]) },
}));
vi.mock("../../state/atom-registry", () => ({
  get appAtomRegistry() {
    return registry;
  },
}));
vi.mock("../../state/server", () => ({
  get environmentServerConfigsAtom() {
    return configsAtom;
  },
  serverEnvironment: {},
}));
vi.mock("../../state/presentation", () => ({ favoriteConfigsAtom: () => configsAtom }));
vi.mock("../../state/use-privacy-mode", () => ({ usePrivacyMode: () => false }));
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: "prefs" }));
vi.mock("../../state/workspace", () => ({ workspaceConnections: {} }));
vi.mock("@effect/atom-react", async () => {
  const { pendingFavoritesAtom } = await import("@t3tools/client-runtime/model-favorites");
  return {
    RegistryContext: createContext(null),
    useAtomValue: (atom: unknown) =>
      atom === configsAtom || atom === pendingFavoritesAtom ? new Map() : { _tag: "Initial" },
  };
});
vi.mock("./use-legacy-plan-mode-enabled", () => ({
  useLegacyPlanModeState: () => ({ enabled: false }),
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/AndroidScreenHeader", () => ({ AndroidScreenHeader: () => null }));
vi.mock("../autoModel/AutoModelToggle", () => ({ AutoModelToggle: () => null }));
vi.mock("../../components/AndroidAnchoredMenu", () => ({ AndroidAnchoredMenu: () => null }));
vi.mock("../../components/ControlPillMenu", () => ({ ControlPillMenu: () => null }));
vi.mock("../../components/MaterialButton", () => ({ MaterialButton: () => null }));
vi.mock("../../components/MaterialIconButton", () => ({ MaterialIconButton: () => null }));
vi.mock("../../components/ProviderIcon", () => ({
  MakerLogoIcon: () => null,
  ProviderIcon: () => null,
}));
vi.mock("../../components/ThemedSwitch", () => ({ ThemedSwitch: () => null }));
vi.mock("../../components/FastModeBolt", () => ({ FastModeBolt: () => null }));
vi.mock("./ModelManagerCard", () => ({ ModelManagerCard: () => null }));
vi.mock("./ChatGptSharingStatus", () => ({ ChatGptSharingStatus: () => null }));
vi.mock("./ThreadSettingsEffort", () => ({ ThreadSettingsEffort: () => null }));
vi.mock("./new-task-flow-provider", () => ({ useNewTaskFlow: () => null }));

const environmentId = EnvironmentId.make("phone");
const threadId = ThreadId.make("chat");
const instanceId = ProviderInstanceId.make("codex-work");
const options = [{ id: "reasoningEffort", value: "high" }];
const models: ModelOption[] = ["gpt-5.4", "gpt-5.5", "gpt-5.6"].map((model) => ({
  key: model,
  label: model,
  subtitle: "",
  providerKey: instanceId,
  providerLabel: "Work",
  providerDriver: "codex",
  isDefault: false,
  isLegacy: false,
  capabilities: null,
  selection: { instanceId, model, options },
}));
const personal = ProviderInstanceId.make("codex-personal");
const groups = [
  {
    providerKey: personal,
    providerLabel: "Personal",
    models: models.slice(0, 2).map((option) => ({
      ...option,
      key: "personal:" + option.key,
      providerKey: personal,
      providerLabel: "Personal",
      selection: { ...option.selection, instanceId: personal, options: [] },
    })),
  },
  { providerKey: instanceId, providerLabel: "Work", models },
];
const configsAtom = Atom.make(new Map<EnvironmentId, ServerConfig>());
const shellAtom = Atom.make<{ modelSelection: ModelSelection; runtimeMode: RuntimeMode } | null>(
  null,
);
let registry: ReturnType<typeof AtomRegistry.make>;
const publish = vi.fn(
  (command: {
    environmentId: EnvironmentId;
    input: {
      threadId: ThreadId;
      modelSelection: ModelSelection;
      fallbackRuntimeMode?: RuntimeMode;
    };
  }) => {
    selected = command.input.modelSelection;
    runtimeMode = command.input.fallbackRuntimeMode ?? runtimeMode;
    registry.set(shellAtom, { modelSelection: selected, runtimeMode });
    return Promise.resolve({ _tag: "Success" });
  },
);
const onSave = vi.fn();
const chooseRuntime = vi.fn();
const publishRuntime = vi.fn();
let selected: ModelSelection;
let runtimeMode: RuntimeMode;
let supported: RuntimeMode[] | undefined;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Sheet({ existing, agent = false }: { existing: boolean; agent?: boolean }) {
  const pick = useThreadModelPick(
    {
      id: threadId,
      source: makeRawThreadShell({
        id: threadId,
        ...(agent ? { createdBy: "agent", creationSource: "mcp" } : {}),
      }),
      environmentId,
      modelSelection: selected,
      runtimeMode,
      interactionMode: "default",
    },
    {
      providers: [
        {
          instanceId: personal,
          driver: "codex",
          supportedRuntimeModes: ["full-access"],
          models: [],
        },
        {
          instanceId,
          driver: "codex",
          supportedRuntimeModes: supported,
          models: models.map(({ selection }) => ({ slug: selection.model, capabilities: null })),
        },
      ],
    } as unknown as ServerConfig,
  );
  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={null}
      currentThreadInstanceId={existing ? selected.instanceId : undefined}
      providerGroups={groups}
      selectedModel={selected}
      onSelectModel={(option, _pinned, modelPick) =>
        existing
          ? pick(option.selection, modelPick ? { modelPick } : undefined)
          : onSave(option.selection)
      }
      runtimeMode={runtimeMode}
      onUpdateRuntimeMode={chooseRuntime}
      optionDescriptors={[]}
      onUpdateOptionSelections={vi.fn()}
      turnRunning={existing}
      onClose={() => root.render(null)}
    />
  );
}
function render(existing = true) {
  act(() => root.render(<Sheet existing={existing} />));
}
function row(model: string) {
  const found = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
  ).find((el) => el.textContent?.toLowerCase().includes(model));
  expect(found, container.textContent ?? "").toBeDefined();
  return found!;
}
function button(label: string) {
  return Array.from(container.querySelectorAll("button")).find((el) => el.textContent === label)!;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  registry = AtomRegistry.make();
  selected = models[0]!.selection;
  runtimeMode = "full-access";
  supported = ["approval-required", "auto"];
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  registry.dispose();
  vi.unstubAllGlobals();
});

it("publishes the row's model, options, account and compatible runtime before dismissal", () => {
  render();
  act(() => row("5.5").click());
  expect(publish.mock.calls).toEqual([
    [
      {
        environmentId,
        input: {
          threadId,
          modelSelection: models[1]!.selection,
          modelPick: { model: models[1]!.selection.model, modelPickedAt: expect.any(Number) },
          fallbackRuntimeMode: "approval-required",
        },
      },
    ],
  ]);
  act(() => root.render(null));
  expect(runtimeMode).toBe("approval-required");
  render();
  expect(row("5.5").getAttribute("aria-checked")).toBe("true");
  selected = models[0]!.selection;
  render();
  expect(row("5.4").getAttribute("aria-checked")).toBe("true");
  expect(row("5.5").getAttribute("aria-checked")).toBe("false");
  act(() => button("Done").click());
  expect(publish).toHaveBeenCalledTimes(1);
  expect(chooseRuntime).not.toHaveBeenCalled();
});
it("allows a switch inside an agent chat without updating the phone or sending a personal choice", () => {
  act(() => root.render(<Sheet existing agent />));
  act(() => row("5.5").click());
  expect(publish.mock.calls[0]?.[0]).toMatchObject({
    input: { modelSelection: models[1]!.selection },
  });
  expect(publish.mock.calls[0]?.[0]?.input).not.toHaveProperty("modelPick");
  expect(setStickyComposerModelSelection).not.toHaveBeenCalled();
});
it("moves from a full-access account to a model on a supervised account", () => {
  selected = { ...models[0]!.selection, instanceId: personal };
  render();
  act(() => row("5.6").click());
  expect(publish.mock.calls).toEqual([
    [
      {
        environmentId,
        input: {
          threadId,
          modelSelection: models[2]!.selection,
          modelPick: { model: models[2]!.selection.model, modelPickedAt: expect.any(Number) },
          fallbackRuntimeMode: "approval-required",
        },
      },
    ],
  ]);
});
it.each([{ modes: undefined }, { modes: [] }, { modes: ["full-access"] }] as const)(
  "skips the runtime correction with supported modes $modes",
  async ({ modes }) => {
    supported = modes && [...modes];
    render();
    await act(async () => row("5.5").click());
    expect(publish.mock.calls).toEqual([
      [
        {
          environmentId,
          input: {
            threadId,
            modelSelection: models[1]!.selection,
            modelPick: { model: models[1]!.selection.model, modelPickedAt: expect.any(Number) },
          },
        },
      ],
    ]);
  },
);
it.each(["original", "manual", "remote model"] as const)(
  "reconciles a late catalog after leaving the chat (%s)",
  async (change) => {
    supported = [];
    render();
    await act(async () => {
      row("5.5").click();
      row("5.5").click();
    });
    act(() => root.render(null));
    expect(publishRuntime).not.toHaveBeenCalled();
    if (change === "manual") runtimeMode = "auto";
    if (change === "remote model") selected = models[0]!.selection;
    registry.set(shellAtom, { modelSelection: selected, runtimeMode });
    const config = {
      providers: [
        {
          instanceId,
          driver: "codex",
          models: [],
          supportedRuntimeModes: ["approval-required", "auto"],
        },
      ],
    } as unknown as ServerConfig;
    registry.set(configsAtom, new Map([[environmentId, config]]));
    registry.set(configsAtom, new Map([[environmentId, config]]));
    expect(publishRuntime.mock.calls).toEqual(
      change !== "original"
        ? []
        : [[{ environmentId, input: { threadId, runtimeMode: "approval-required" } }]],
    );
  },
);
it("discards a new chat pick on Cancel and applies the next pick on Save", () => {
  render(false);
  act(() => row("5.5").click());
  act(() => button("Cancel").click());
  expect(onSave).not.toHaveBeenCalled();
  render(false);
  expect(row("5.4").getAttribute("aria-checked")).toBe("true");
  act(() => row("5.5").click());
  act(() => button("Save").click());
  expect(onSave.mock.calls).toEqual([[{ instanceId: personal, model: "gpt-5.5", options: [] }]]);
  expect(publish).not.toHaveBeenCalled();
});
