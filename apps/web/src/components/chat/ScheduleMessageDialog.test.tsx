// @vitest-environment jsdom
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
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
        onRepeat={vi.fn()}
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

it("cannot schedule or repeat text replaced by another window while choosing the time", async () => {
  const schedule = vi.fn(async () => {});
  const render = (prompt: string) =>
    act(async () =>
      root.render(
        <ScheduleMessageDialog
          prompt={prompt}
          computer="Workshop"
          disabledReason={null}
          onClose={vi.fn()}
          onSchedule={schedule}
          onRepeat={vi.fn()}
        />,
      ),
    );
  await render("Count the bags");
  const form = document.querySelector<HTMLInputElement>("#schedule-message-time")!.form!;
  await act(async () =>
    [...form.querySelectorAll("button")].find((b) => b.textContent === "Tomorrow")!.click(),
  );
  await render("Unfinished follow-up");
  await act(async () => form.requestSubmit());
  expect(schedule).not.toHaveBeenCalled();
  expect(form.textContent).not.toContain("Repeat this message");
  expect(form.textContent).toContain("draft changed");
  // Undoing that edit brings the reviewed text back.
  await render("Count the bags");
  expect(form.textContent).toContain("Repeat this message");
  await act(async () => form.requestSubmit());
  expect(schedule).toHaveBeenCalledOnce();
});

it("fills in the usual times with one click, and marks the one that is set", async () => {
  vi.useFakeTimers({ now: new Date(2027, 0, 6, 10, 30, 20), toFake: ["Date"] });
  try {
    const schedule = vi.fn(async (_runAt: string) => {});
    await act(async () =>
      root.render(
        <ScheduleMessageDialog
          prompt="Review this"
          computer="Workshop"
          disabledReason={null}
          onClose={vi.fn()}
          onSchedule={schedule}
          onRepeat={vi.fn()}
        />,
      ),
    );
    const input = document.querySelector<HTMLInputElement>("#schedule-message-time")!;
    const pressed = () =>
      [...document.querySelectorAll('[aria-pressed="true"]')].map((button) => button.textContent);
    expect(input.value).toBe("2027-01-06T11:30");
    expect(pressed()).toEqual(["In 1 hour"]);
    const tomorrow = [...input.form!.querySelectorAll("button")].find(
      (button) => button.textContent === "Tomorrow",
    )!;
    await act(async () => tomorrow.click());
    expect(input.value).toBe("2027-01-07T09:00");
    expect(pressed()).toEqual(["Tomorrow"]);
    await act(async () => tomorrow.click());
    expect(input.value).toBe("2027-01-07T09:00");
    expect(pressed()).toEqual(["Tomorrow"]);
    expect(schedule).not.toHaveBeenCalled();
    await act(async () => input.form!.requestSubmit());
    expect(schedule.mock.lastCall?.[0]).toBe(new Date(2027, 0, 7, 9).toISOString());
  } finally {
    vi.useRealTimers();
  }
});

it("hands the chosen time over to a repeating task, and schedules nothing itself", async () => {
  const steps: string[] = [];
  const schedule = vi.fn(async () => {});
  const dialog = (disabledReason: string | null) => (
    <ScheduleMessageDialog
      prompt="Review this"
      computer="Workshop"
      disabledReason={disabledReason}
      onClose={() => steps.push("closed")}
      onSchedule={schedule}
      onRepeat={(timeOfDay) => steps.push(`repeat at ${timeOfDay}`)}
    />
  );
  const repeat = () =>
    [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Repeat this message…",
    );
  await act(async () => root.render(dialog("Choose one model before scheduling a message.")));
  expect(repeat()).toBeUndefined();
  await act(async () => root.render(dialog(null)));
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>("#schedule-message-time")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "2027-01-07T07:30",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => repeat()!.click());
  expect(steps).toEqual(["closed", "repeat at 07:30"]);
  expect(schedule).not.toHaveBeenCalled();
});

it.each([
  ["2027-11-07T05:30:20Z", "In 1 hour"],
  ["2027-11-07T03:30:20Z", "In 3 hours"],
])("keeps the later 1:30 AM selected by the preset from %s", async (now, label) => {
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ now: Date.parse(now), toFake: ["Date"] });
  try {
    const schedule = vi.fn(async (_runAt: string) => {});
    await act(async () =>
      root.render(
        <ScheduleMessageDialog
          prompt="Check the result"
          computer="Workshop"
          disabledReason={null}
          onClose={vi.fn()}
          onSchedule={schedule}
          onRepeat={vi.fn()}
        />,
      ),
    );
    const input = document.querySelector<HTMLInputElement>("#schedule-message-time")!;
    if (label !== "In 1 hour") {
      const button = [...input.form!.querySelectorAll("button")].find(
        (b) => b.textContent === label,
      )!;
      await act(async () => button.click());
    }
    expect(input.value).toBe("2027-11-07T01:30");
    // The clock advances while the user reads the dialog. The selected instant
    // is still ahead even once the first 1:30 has passed.
    vi.setSystemTime(Date.parse("2027-11-07T05:32:00Z"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => input.form!.requestSubmit());
    expect(schedule.mock.lastCall?.[0]).toBe("2027-11-07T06:30:00.000Z");
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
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
        onRepeat={vi.fn()}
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
        onRepeat={vi.fn()}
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
        onRepeat={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).toContain("Look at bug.png tomorrow");
});

it("shows a quoted answer as its masked words without a t3-citation address", async () => {
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("local"),
    threadId: ThreadId.make("t1"),
    messageId: MessageId.make("m1"),
    text: "Check src/almond.ts:12-18 here.",
    start: 0,
    end: 31,
    prefix: "",
    suffix: "",
  });
  await act(async () =>
    root.render(
      <ScheduleMessageDialog
        prompt={`Follow up: ${quote}`}
        cwd="/project"
        computer="Workshop"
        disabledReason={null}
        onClose={() => {}}
        onSchedule={async () => {}}
        onRepeat={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).not.toContain("almond");
  expect(document.body.textContent).not.toContain("t3-citation://");
  expect(document.body.textContent).toContain(
    `Follow up: Check ${privacyLabel(true, "File", "/project/src/almond.ts", "")} here.`,
  );
});
