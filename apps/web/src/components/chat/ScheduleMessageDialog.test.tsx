// @vitest-environment jsdom
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { threadContextRecord, threadContextReference } from "../../lib/composerContextRecords";
import { ScheduleMessageDialog } from "./ScheduleMessageDialog";

vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => true }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it("submits the date field through its form and blocks duplicate submissions", async () => {
  let finish: (() => void) | undefined;
  const schedule = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const close = vi.fn();
  await act(async () =>
    root.render(
      <ScheduleMessageDialog
        prompt="Review this"
        computer="Workshop"
        disabledReason={null}
        onClose={close}
        onSchedule={schedule}
      />,
    ),
  );
  const input = document.querySelector<HTMLInputElement>("#schedule-message-time")!;
  expect(document.body.textContent).toContain("If Workshop is offline");
  const form = input.form;
  expect(form).not.toBeNull();
  const submit = [...form!.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Schedule message"),
  )!;
  expect(submit.type).toBe("submit");
  act(() => {
    form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(schedule).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  await act(async () => finish!());
  expect(close).toHaveBeenCalledOnce();
});

it("does not repeat the empty-composer message in both the preview box and alert", async () => {
  await act(async () =>
    root.render(
      <ScheduleMessageDialog
        prompt=""
        computer="Workshop"
        disabledReason="Write a message in the composer first."
        onClose={vi.fn()}
        onSchedule={vi.fn()}
      />,
    ),
  );
  const bodyText = document.body.textContent ?? "";
  const matches = bodyText.match(/Write a message in the composer first\./g) ?? [];
  expect(matches).toHaveLength(1);
});

it("keeps a mentioned chat private while explaining why a message cannot be scheduled", async () => {
  const chat = threadContextRecord(
    { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("other") },
    "Project notes",
  );
  await act(async () =>
    root.render(
      <ScheduleMessageDialog
        computer="Workshop"
        prompt={`Review ${formatInlineContextReference(threadContextReference(chat))}\n  after lunch`}
        threadContexts={[chat]}
        disabledReason="Scheduled messages support text only."
        onClose={vi.fn()}
        onSchedule={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).not.toContain(chat.title);
  expect(document.body.textContent).toContain(
    `Review ${privacyLabel(true, "Chat", chat.threadId, chat.title)}\n  after lunch`,
  );
});

it("shows a picture in the text by its name", async () => {
  const chip = formatInlineContextReference({ kind: "image", contextId: "a1", label: "bug.png" });
  await act(async () =>
    root.render(
      <ScheduleMessageDialog
        prompt={`Look at ${chip} tomorrow`}
        computer="Workshop"
        disabledReason="Scheduled messages support text only."
        onClose={() => {}}
        onSchedule={async () => {}}
      />,
    ),
  );
  expect(document.body.textContent).toContain("Look at bug.png tomorrow");
});
