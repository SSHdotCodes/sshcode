import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { sessionBoxName } from "@t3tools/shared/sessionBoxes";
import { expect, it, vi } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { sessionBoxFacesFor } from "./sessionBoxes.ts";

vi.mock("@t3tools/shared/sessionBoxes", async (original) => {
  const actual = await original<typeof import("@t3tools/shared/sessionBoxes")>();
  return { ...actual, sessionBoxName: vi.fn(actual.sessionBoxName) };
});

it("gives a long list its paintings by topic without shortening every title", () => {
  const titles = [
    "Fix the sidebar crash on the [settings page](https://example.com/website/gpu)",
    "`benchmark` the **router** 🚀 and compare it with the old one, twice, on Tower and on the Mac",
    "New chat.",
    "Screenshot.png",
    "",
    "why does the phone app forget which account it uses when it was offline over night?",
  ];
  const threads = titles.map((title, index) => ({
    ...presentThreadShell(EnvironmentId.make("mac"), v2ThreadShell),
    id: ThreadId.make(`chat-${index}`),
    title,
  }));
  const faces = sessionBoxFacesFor(threads);
  expect(sessionBoxName).not.toHaveBeenCalled();
  // The same topic the chat's name carries.
  for (const thread of threads) {
    expect(faces.get(thread.id)).toMatch(
      new RegExp(`^topic-${sessionBoxName(thread.title).topic}(-\\d+)?$`),
    );
  }
});
