// @vitest-environment jsdom
import { ProviderDriverKind, type ServerProviderModel } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TraitsPicker } from "./TraitsPicker";

const model: ServerProviderModel = {
  slug: "mock",
  name: "Mock",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        currentValue: "high",
        options: [
          { id: "high", label: "High" },
          { id: "ultrathink", label: "Ultrathink" },
        ],
        promptInjectedValues: ["ultrathink"],
      },
    ],
  },
};

const code = "\tif ready:\n\t\treturn latest\n\n";
const withEffort = "Ultrathink:\n" + code;

it.each([
  { draft: code, choice: "Ultrathink", expected: withEffort },
  { draft: withEffort, choice: "High", expected: code },
])(
  "keeps the draft's tabs and blank lines when picking $choice",
  async ({ draft, choice, expected }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    let prompt = draft;
    try {
      await act(async () =>
        root.render(
          <TraitsPicker
            provider={ProviderDriverKind.make("claudeAgent")}
            models={[model]}
            model={model.slug}
            planModeEnabled
            prompt={draft}
            onPromptChange={(value) => {
              prompt = value;
            }}
          />,
        ),
      );
      await act(async () => host.querySelector("button")!.click());
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (row) => row.textContent === choice,
      );
      await act(async () => item!.click());
      expect(prompt).toBe(expected);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
