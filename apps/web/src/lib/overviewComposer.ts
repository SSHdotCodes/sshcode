import {
  type EnvironmentId,
  type OrchestrationMessageContext,
  type ScopedThreadRef,
  ThreadContextRecord,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { replaceTextRange, type ComposerTrigger } from "../composer-logic";
import { useComposerDraftStore } from "../composerDraftStore";
import { keptTextTarget } from "../hooks/useKeptText";
import { inlineContextReferenceReplacement } from "./composerContextReferences";
import { threadContextRecord, threadContextReference } from "./composerContextRecords";

const isThreadContextRecord = Schema.is(ThreadContextRecord);

/** Where a computer's Overview keeps the question being written. */
export const overviewDraftTarget = (environmentId: EnvironmentId) =>
  keptTextTarget(`overview:${environmentId}`);

/** Puts a question that could not be sent back in its box, unless a new one is started there. */
export function returnOverviewQuestion(
  environmentId: EnvironmentId,
  text: string,
  context: OrchestrationMessageContext | undefined,
) {
  const store = useComposerDraftStore.getState();
  const target = overviewDraftTarget(environmentId);
  if (store.getComposerDraft(target)?.prompt) return;
  store.setPrompt(target, text);
  store.addThreadContexts(target, context?.records.filter(isThreadContextRecord) ?? [], {
    appendReference: false,
  });
  const restored = store.getComposerDraft(target);
  return () => {
    const current = useComposerDraftStore.getState();
    if (restored && current.getComposerDraft(target) === restored)
      current.clearComposerContent(target);
  };
}

export function insertOverviewChatMention(
  text: string,
  trigger: ComposerTrigger,
  thread: ScopedThreadRef,
  title: string,
) {
  const record = threadContextRecord(thread, title);
  const replacement = inlineContextReferenceReplacement(
    text,
    { start: trigger.rangeStart, end: trigger.rangeEnd },
    [threadContextReference(record)],
  );
  return {
    ...replaceTextRange(text, replacement.start, replacement.end, replacement.text),
    record,
  };
}

/** Deleted chips leave no hidden context in the question sent to Overview. */
export function overviewMessageContext(
  text: string,
  threads: ReadonlyArray<ThreadContextRecord>,
): OrchestrationMessageContext | undefined {
  const ids = new Set(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  const records = threads.filter((record) => ids.has(record.contextId));
  return records.length > 0 ? { version: 1, records } : undefined;
}
