// @vitest-environment jsdom
import {
  EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import { answerChangeMessage } from "@t3tools/shared/answerChange";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock("../../assets/assetUrls", () => ({ useAssetUrls: () => [] }));

import { toastManager } from "../ui/toast";
import { answerToChange, ChangeAnswerDialog } from "./ChangeAnswerDialog";

const option = (label: string) => ({ label, description: label });
const installs: OrchestrationV2UserInputQuestion = {
  id: "installs",
  header: "Installs",
  question: "When should I install?",
  options: [option("Now"), option("In the morning")],
};
const surfaces: OrchestrationV2UserInputQuestion = {
  id: "surfaces",
  header: "Surfaces",
  question: "Which ones?",
  options: [option("Web"), option("Desktop")],
  multiSelect: true,
};
const requestId = "card";
const environmentId = EnvironmentId.make("computer");

describe("the answer an agent has now", () => {
  type Rows = OrchestrationV2ThreadProjection["visibleTurnItems"];
  const rows = (...items: object[]) => items.map((item) => ({ item })) as unknown as Rows;
  const card = {
    type: "user_input_request",
    requestId,
    questions: [installs],
    questionAnswer: { requestId, answers: { installs: "Now" }, attachmentsByQuestionId: {} },
  };
  const change = (label: string, before: string) => ({
    type: "user_message",
    createdBy: "user",
    ...answerChangeMessage({
      requestId,
      questions: [installs],
      answers: { installs: before },
      choices: { installs: { options: [label], words: "" } },
    })!,
  });

  it("is the last change, whatever row was clicked", () => {
    expect(answerToChange(rows(card), requestId)?.answers).toEqual({ installs: "Now" });
    expect(
      answerToChange(
        rows(card, change("In the morning", "Now"), { type: "user_message" }),
        requestId,
      ),
    ).toEqual({ questions: [installs], answers: { installs: "In the morning" } });
    expect(answerToChange(rows(card), "another card")).toBeNull();
  });

  it("can still be changed while its card is in an older page", () => {
    expect(answerToChange(rows(change("In the morning", "Now")), requestId)).toMatchObject({
      questions: [{ id: "installs", question: installs.question, options: [] }],
      answers: { installs: "In the morning" },
    });
  });

  it("ignores agent or linked-peer messages that carry answer-change metadata", () => {
    const spoofed = {
      ...change("In the morning", "Now"),
      createdBy: "agent",
    };
    const fromPeer = {
      ...change("In the morning", "Now"),
      createdBy: "user",
      linkedPeer: { linkId: "link-1", peerName: "Other" },
    };
    expect(answerToChange(rows(card, spoofed, fromPeer), requestId)?.answers).toEqual({
      installs: "Now",
    });
  });
});

describe("the dialog", () => {
  let root: Root;
  let container: HTMLElement;
  const onSend = vi.fn<(message: { readonly text: string }) => Promise<void>>();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    onSend.mockReset().mockResolvedValue();
    onClose.mockReset();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const show = (question: OrchestrationV2UserInputQuestion, answer: unknown) =>
    act(async () =>
      root.render(
        <ChangeAnswerDialog
          requestId={requestId}
          questions={[question]}
          answers={{ [question.id]: answer }}
          environmentId={environmentId}
          onSend={onSend}
          onClose={onClose}
        />,
      ),
    );
  const pick = async (role: "radio" | "checkbox", index: number) =>
    act(async () => document.querySelectorAll<HTMLElement>(`[role=${role}]`)[index]!.click());
  const sendButton = () =>
    [...document.querySelectorAll("button")].find(({ type }) => type === "submit")!;
  const send = () => act(async () => sendButton().click());
  const write = (words: string) =>
    act(async () => {
      const box = document.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        box,
        words,
      );
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("sends only another answer, once", async () => {
    let sent = () => {};
    onSend.mockImplementation(() => new Promise((resolve) => (sent = resolve)));
    await show(installs, "Now");
    expect(sendButton().disabled).toBe(true);
    await pick("radio", 1);
    await send();
    await send();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0].text).toBe(
      "I changed my answer.\n\nWhen should I install?\nNew answer: In the morning\nBefore: Now",
    );
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => sent());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open with the choice when sending fails", async () => {
    onSend.mockRejectedValueOnce(new Error("The computer is offline."));
    await show(installs, "Now");
    await pick("radio", 1);
    await send();
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "The computer is offline.",
    );
    expect(onClose).not.toHaveBeenCalled();
    await send();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes while it sends, and still says when that failed", async () => {
    const notice = vi.spyOn(toastManager, "add").mockReturnValue("notice");
    let fail = (_cause: Error) => {};
    onSend.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await show(installs, "Now");
    await pick("radio", 1);
    await send();
    const close = [...document.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Close",
    )!;
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    await act(async () => fail(new Error("The computer is offline.")));
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "error", description: "The computer is offline." }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    notice.mockRestore();
  });

  it("takes words instead of an option, and drops them when an option is picked again", async () => {
    await show(installs, "Now");
    await pick("radio", 2);
    expect(sendButton().disabled).toBe(true);
    await write("Only tonight");
    expect(sendButton().disabled).toBe(false);
    await pick("radio", 0);
    expect(document.querySelector("textarea")).toBeNull();
    expect(sendButton().disabled).toBe(true);
    await pick("radio", 2);
    await write("Only tonight");
    await send();
    expect(onSend.mock.calls[0]![0].text).toContain("New answer: Only tonight");
  });

  it("adds and removes several answers", async () => {
    await show(surfaces, ["Web"]);
    await pick("checkbox", 0);
    expect(sendButton().disabled).toBe(true);
    await pick("checkbox", 1);
    await send();
    expect(onSend.mock.calls[0]![0].text).toContain("New answer: Desktop\nBefore: Web");
  });

  it("keeps live answers for untouched questions and blocks duplicate sends from another device", async () => {
    const renderBoth = (answers: Readonly<Record<string, unknown>>) =>
      act(async () =>
        root.render(
          <ChangeAnswerDialog
            requestId={requestId}
            questions={[installs, surfaces]}
            answers={answers}
            environmentId={environmentId}
            onSend={onSend}
            onClose={onClose}
          />,
        ),
      );
    await renderBoth({ installs: "Now", surfaces: ["Web"] });
    // User edits installs on this device.
    await pick("radio", 1);
    // Meanwhile another device changes surfaces to Desktop.
    await renderBoth({ installs: "Now", surfaces: ["Desktop"] });
    await send();
    expect(onSend).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]![0] as {
      readonly text: string;
      readonly context: {
        readonly records: ReadonlyArray<{
          readonly payload: { readonly answer: { readonly answers: Record<string, unknown> } };
        }>;
      };
    };
    expect(sent.text).toContain("New answer: In the morning\nBefore: Now");
    expect(sent.text).not.toContain("Which ones?");
    expect(sent.context.records[0]!.payload.answer.answers).toEqual({
      installs: "In the morning",
      surfaces: ["Desktop"],
    });

    // If the other device already sent the same change, Send disables instead of duplicating.
    onSend.mockClear();
    await renderBoth({ installs: "In the morning", surfaces: ["Desktop"] });
    expect(sendButton().disabled).toBe(true);
  });
});
