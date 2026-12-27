import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { plainContextText } from "@t3tools/shared/composerContextReferences";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { fileBasename } from "@t3tools/shared/path";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import { truncate } from "@t3tools/shared/String";

import { collectModelMentionsOutsideCodeBlocks } from "../composerModelMentions.ts";

export interface ThreadTitleSeedInput {
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly name: string; readonly type?: string }>;
  readonly fallbackLabels?: ReadonlyArray<string | null | undefined>;
}

function fileChipLabels(value: string): string {
  if (!value.includes("](")) return value;
  let text = "";
  let cursor = 0;
  // The editor recognizes a chip once a space follows it. Sent prompts are already trimmed.
  for (const token of collectComposerInlineTokens(`${value} `)) {
    if (token.type !== "mention" || !token.source.startsWith("[")) continue;
    text += value.slice(cursor, token.start) + fileBasename(token.value);
    cursor = token.end;
  }
  return text + value.slice(cursor);
}

function normalizeTitleSeed(value: string): string {
  // A chip reads as its label: a chat started from "[Some chat](t3-context://…)" seeds that name.
  let text = "";
  let cursor = 0;
  for (const mention of collectModelMentionsOutsideCodeBlocks(value)) {
    text += value.slice(cursor, mention.start) + mention.model;
    cursor = mention.end;
  }
  // A title shows in lists, alerts and window titles, long after the key in the message was meant
  // for one agent. Before the text is cut short: half a key no longer looks like one.
  return sanitizeDiagnosticText(
    plainContextText(assistantCitationsToPlainText(fileChipLabels(text + value.slice(cursor)))),
  );
}

export function deriveThreadTitleSeed(input: ThreadTitleSeedInput): string {
  const text = normalizeTitleSeed(input.text);
  if (text.length > 0) {
    return truncate(text);
  }

  const attachment = input.attachments[0];
  const attachmentName = normalizeTitleSeed(attachment?.name ?? "");
  if (attachmentName.length > 0) {
    return truncate(`${attachment?.type === "file" ? "File" : "Image"}: ${attachmentName}`);
  }

  for (const label of input.fallbackLabels ?? []) {
    const normalized = normalizeTitleSeed(label ?? "");
    if (normalized.length > 0) {
      return truncate(normalized);
    }
  }

  return "New thread";
}
