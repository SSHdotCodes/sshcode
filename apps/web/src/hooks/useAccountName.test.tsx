import { ProviderDriverKind } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

const privacy = vi.hoisted(() => ({ hidden: true }));
vi.mock("./usePrivacyMode", () => ({ usePrivacyMode: () => privacy.hidden }));

import { useAccountName } from "./useAccountName";

function Name(props: { readonly label: string; readonly driver?: string }) {
  const driver = props.driver === undefined ? undefined : ProviderDriverKind.make(props.driver);
  return useAccountName()("one", props.label, driver);
}
const shown = (label: string, driver?: string) =>
  renderToStaticMarkup(<Name label={label} {...(driver === undefined ? {} : { driver })} />);

it("hides only the part of a name that a person chose", () => {
  for (const label of [
    "Claude Code",
    "Step Code",
    "OpenCode Go",
    "Mistral Vibe · Mistral cloud",
    "Pi · Open models",
    "Kimi Code · OpenRouter",
  ])
    expect(shown(label)).toBe(label);
  expect(shown("somethingNew", "somethingNew")).toBe("somethingNew");
  expect(shown("Work")).toMatch(/^Account \w+$/);
  expect(shown("sky@example.com")).toMatch(/^Account \w+$/);
  expect(shown("Pi · My lab")).toMatch(/^Pi · Account \w+$/);
  expect(shown("My lab · team seven")).toMatch(/^Account \w+$/);
  privacy.hidden = false;
  expect(shown("Pi · My lab")).toBe("Pi · My lab");
});
