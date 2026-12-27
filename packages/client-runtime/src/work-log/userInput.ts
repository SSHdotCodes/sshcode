import { type UserInputAttachmentAnswerPayload } from "@t3tools/contracts";
import { linksAsWords } from "@t3tools/shared/messagePreview";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function getQuestionAnswerText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(getQuestionAnswerText).filter(Boolean).join(", ");
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers) : "";
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

/** Until the card loads, the message holds "question\nanswer" blocks. */
export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload | string,
): string {
  const answers =
    typeof answer === "string"
      ? answer.split(/\n{2,}/).map((block) => block.split("\n").slice(1).join(" ").trim())
      : Object.values(answer.answers).map(getQuestionAnswerText);
  const text = answers
    .filter(Boolean)
    .map((part) => (part.includes("](") ? linksAsWords(part) || part : part))
    .join(" · ");
  if (text || typeof answer === "string") {
    return text.replace(/\s+/g, " ").trim();
  }
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return (
    attachments.length > 0
      ? attachments.join(", ")
      : Object.values(answer.questionTextById ?? {}).join(" · ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some(getQuestionAnswerText) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
