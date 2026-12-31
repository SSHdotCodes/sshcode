// @vitest-environment jsdom
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { PullRequestLabelPicker } from "./PullRequestLabelPicker";
import { PullRequestReviewerPicker } from "./PullRequestReviewerPicker";

const { command, toast } = vi.hoisted(() => ({ command: vi.fn(), toast: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => command }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("../ui/toast", () => ({ toastManager: { add: toast } }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      candidates: [
        {
          name: "Zuqtag",
          description: "Owned by Zuqteam",
          login: "Zuqreviewer",
          id: "reviewer-id",
          kind: "user",
        },
      ],
    },
  }),
}));
vi.mock("../ui/combobox", () => ({
  Combobox: ({
    items,
    onValueChange,
    children,
  }: {
    items: string[];
    onValueChange: (key: string) => void;
    children: ReactNode;
  }) => (
    <button type="button" onClick={() => onValueChange(items[0]!)}>
      {children}
    </button>
  ),
  ComboboxTrigger: () => null,
  ComboboxPopup: "span",
  ComboboxSearchInput: () => null,
  ComboboxList: "span",
  ComboboxItem: ({ children }: { children: ReactNode }) => children,
}));

it.each(["tag", "reviewer"])(
  "keeps the real %s in the request and follows privacy changes in an open toast",
  async (kind) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
    const host = document.createElement("div");
    const root = createRoot(host);
    const Picker = kind === "tag" ? PullRequestLabelPicker : PullRequestReviewerPicker;
    const value = kind === "tag" ? "Zuqtag" : "Zuqreviewer";
    command.mockResolvedValueOnce(
      kind === "tag"
        ? AsyncResult.failure(Cause.fail(new Error("Rejected Zuqtag")))
        : AsyncResult.success(undefined),
    );
    try {
      await act(async () =>
        root.render(
          <Picker
            allowed
            environmentId={EnvironmentId.make("test")}
            reference={{
              projectId: ProjectId.make("project"),
              repository: "example/repo",
              number: 1,
            }}
          />,
        ),
      );
      expect(host.textContent).not.toContain("Zuq");
      await act(async () => host.querySelector("button")!.click());
      expect(command.mock.lastCall![0].input).toMatchObject(
        kind === "tag" ? { labels: [value] } : { reviewers: [{ id: "reviewer-id", kind: "user" }] },
      );
      const { title, description } = toast.mock.lastCall![0];
      await act(async () =>
        root.render(
          <>
            {title}
            {description}
          </>,
        ),
      );
      expect(host.textContent).not.toContain("Zuq");
      expect(host.textContent).toContain(
        kind === "tag" ? "Could not put Tag " : "Review requested from Person ",
      );
      await act(async () =>
        receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
      );
      expect(host.textContent).toBe(
        kind === "tag"
          ? "Could not put Zuqtag onRejected Zuqtag"
          : "Review requested from Zuqreviewer",
      );
      await act(async () =>
        receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
      );
      expect(host.textContent).not.toContain("Zuq");
    } finally {
      act(() => root.unmount());
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      vi.unstubAllGlobals();
    }
  },
);
