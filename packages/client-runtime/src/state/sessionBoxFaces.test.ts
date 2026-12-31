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

it("leaves a computer's paintings alone when another computer answers", () => {
  const chat = (computer: string, index: number, boxFace: string | null) => {
    const shell = presentThreadShell(EnvironmentId.make(computer), { ...v2ThreadShell, boxFace });
    return {
      ...shell,
      id: ThreadId.make(`${computer}-${index}`),
      createdAt: `2026-0${index}-01T00:00:00.000Z`,
    };
  };
  const near = [2, 4, 6].map((index) => chat("near", index, "topic-mobile-3"));
  const far = [1, 3, 5].map((index) => chat("far", index, "topic-mobile-3"));
  const alone = sessionBoxFacesFor(near);
  expect(new Set(alone.values()).size).toBe(near.length);
  const together = sessionBoxFacesFor([far, near].flat());
  for (const { id } of near) expect(together.get(id)).toBe(alone.get(id));
  expect(sessionBoxFacesFor(far).get(far[2]!.id)).toBe(together.get(far[2]!.id));
});
