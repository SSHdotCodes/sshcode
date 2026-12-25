import { describe, expect, it } from "vite-plus/test";

import {
  deleteScheduledTaskQuestion,
  missingScheduledTaskFieldsMessage,
  scheduledTaskFormProblem,
  scheduledTaskNameFromPrompt,
} from "./scheduledTaskForm.ts";

describe("missingScheduledTaskFieldsMessage", () => {
  it("names only the missing fields, by their labels on the form", () => {
    const filled = { name: "Nightly", prompt: "Run it", project: true, model: true };
    expect(missingScheduledTaskFieldsMessage(filled)).toBeNull();
    expect(missingScheduledTaskFieldsMessage({ ...filled, name: "  " })).toBe("Fill in Name.");
    expect(missingScheduledTaskFieldsMessage({ ...filled, name: "", prompt: "" })).toBe(
      "Fill in Name and Prompt.",
    );
    expect(
      missingScheduledTaskFieldsMessage({ name: "", prompt: "", project: false, model: false }),
    ).toBe("Fill in Name, Project, Prompt, and Model.");
  });
});

describe("scheduledTaskFormProblem", () => {
  const ready: Parameters<typeof scheduledTaskFormProblem>[0] = {
    name: "Nightly",
    prompt: "Run it",
    project: true,
    model: true,
    type: "interval",
    schedule: { type: "interval", everyMs: 60_000 },
    hasSecret: false,
    workspace: "worktree",
    checkoutPath: "",
  };
  const says = (change: Partial<typeof ready>) =>
    scheduledTaskFormProblem({ ...ready, ...change })?.message ?? null;

  it("lets a complete form through and names empty fields before anything else", () => {
    expect(says({})).toBeNull();
    expect(says({ prompt: " ", schedule: null })).toBe("Fill in Prompt.");
  });

  it("says what is wrong with each kind of schedule", () => {
    expect(says({ type: "once", schedule: null })).toBe("Choose a valid date and time.");
    expect(says({ type: "fixed_time", schedule: null })).toBe(
      "Choose a time and at least one day.",
    );
    expect(says({ schedule: null })).toBe("Enter an interval of at least one minute.");
    expect(says({ schedule: { type: "interval", everyMs: 59_999 } })).toBe(
      "Enter an interval of at least one minute.",
    );
    expect(says({ schedule: { type: "interval", everyMs: Number.NaN } })).toBe(
      "Enter an interval of at least one minute.",
    );
    expect(says({ type: "webhook", schedule: null })).toBe(
      "Enter whole minutes from 1 to 1440, or leave it blank.",
    );
  });

  it("asks for a signing secret only while the computer keeps none", () => {
    const signed = {
      type: "webhook",
      schedule: {
        type: "webhook",
        signature: { header: "x-signature", encoding: "hex", prefix: "" },
        maxDeliveryAgeMinutes: null,
      },
    } as const;
    expect(says(signed)).toBe("Enter the signature header and secret.");
    expect(says({ ...signed, hasSecret: true })).toBeNull();
  });

  it("needs a path only for a specific checkout", () => {
    expect(says({ workspace: "root" })).toBeNull();
    expect(says({ workspace: "existing_worktree" })).toBe(
      "Enter the path of the checkout to run in.",
    );
    expect(says({ workspace: "existing_worktree", checkoutPath: "/work/app" })).toBeNull();
  });
});

it("says what a delete takes with it", () => {
  const every = { title: "Nightly", schedule: { type: "interval", everyMs: 60_000 } } as const;
  expect(deleteScheduledTaskQuestion(every)).toEqual({
    title: 'Delete scheduled task "Nightly"?',
    message: "Chats it already started are kept.",
  });
  expect(
    deleteScheduledTaskQuestion({ ...every, schedule: { type: "webhook", signature: null } })
      .message,
  ).toBe("Its webhook URL stops working. Chats it already started are kept.");
});

describe("scheduledTaskNameFromPrompt", () => {
  it("takes the first line with words and shortens a long one", () => {
    expect(scheduledTaskNameFromPrompt("\n  Check the build  \nand tell me")).toBe(
      "Check the build",
    );
    expect(scheduledTaskNameFromPrompt(" ")).toBe("");
    const name = scheduledTaskNameFromPrompt("a".repeat(200));
    expect(name).toHaveLength(80);
    expect(name.endsWith("…")).toBe(true);
  });
});
