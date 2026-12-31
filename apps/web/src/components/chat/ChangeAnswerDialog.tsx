import type {
  EnvironmentId,
  OrchestrationMessageContext,
  OrchestrationV2ThreadProjection,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import {
  answerChangeMessage,
  type QuestionChoice,
  questionChoice,
  readAnswerChange,
} from "@t3tools/shared/answerChange";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { questionImageResource } from "./QuestionImages";

/** Long enough for a paragraph; anything longer is a message of its own. */
const WORDS_MAX = 4_000;
/** The radio for the person's own words, which no option's value or label can equal. */
const OWN_WORDS = "\0own words";

type Rows = OrchestrationV2ThreadProjection["visibleTurnItems"];

/**
 * The question as its card asked it, with the answer the agent has now. While the card is in an
 * older page of the chat, the last change still knows the question, without its options.
 */
export function answerToChange(rows: Rows, requestId: string) {
  let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
  let answers: Readonly<Record<string, unknown>> | undefined;
  let questionTextById: Readonly<Record<string, string>> = {};
  for (const { item } of rows) {
    if (item.type === "user_input_request" && item.requestId === requestId) {
      questions = item.questions;
      answers ??= item.questionAnswer?.answers;
    } else if (
      item.type === "user_message" &&
      item.createdBy === "user" &&
      item.linkedPeer === undefined &&
      item.context
    ) {
      const change = readAnswerChange(item);
      if (change?.requestId !== requestId) continue;
      answers = change.answers;
      questionTextById = change.questionTextById ?? {};
    }
  }
  if (answers === undefined) return null;
  questions ??= Object.entries(questionTextById).map(([id, question]) => ({
    id,
    header: question,
    question,
    options: [],
    multiSelect: Array.isArray(answers[id]),
  }));
  return questions.length === 0 ? null : { questions, answers };
}

/** Sends another answer to a question the agent already has an answer to. */
export function ChangeAnswerDialog({
  requestId,
  questions,
  answers,
  environmentId,
  onSend,
  onClose,
}: {
  readonly requestId: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly environmentId: EnvironmentId;
  readonly onSend: (message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
  }) => Promise<void>;
  readonly onClose: () => void;
}) {
  // Keep only questions edited here; untouched ones follow live answers from other devices.
  const [edits, setEdits] = useState<Readonly<Record<string, QuestionChoice>>>({});
  const choices = Object.fromEntries(
    questions.map((question) => [
      question.id,
      edits[question.id] ?? questionChoice(question, answers[question.id]),
    ]),
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const message = answerChangeMessage({ requestId, questions, answers, choices });
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const send = async () => {
    if (message === null || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend(message);
      // Closed meanwhile: another one may be open by now.
      if (!gone.current) onClose();
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : "Try again.";
      if (gone.current)
        toastManager.add({
          type: "error",
          title: "Could not send your new answer",
          description: why,
        });
      else setError(why);
    }
    // After the try, not in `finally`: the React Compiler cannot compile a `finally`.
    setSending(false);
  };
  return (
    <Dialog
      open
      // While it sends too: with the line down that lasts until it is back.
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <DialogHeader>
            <DialogTitle>Change answer</DialogTitle>
            <DialogDescription>
              The agent already has your answer. The new one goes to it as a message.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-5">
              {questions.map((question) => (
                <QuestionFields
                  key={question.id}
                  question={question}
                  choice={choices[question.id] ?? { options: [], words: "" }}
                  environmentId={environmentId}
                  disabled={sending}
                  onChange={(choice) => {
                    setError(null);
                    setEdits((current) => ({ ...current, [question.id]: choice }));
                  }}
                />
              ))}
            </div>
            {error === null ? null : (
              <p role="alert" className="mt-3 text-destructive text-sm">
                Could not send your answer. {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {sending ? "Close" : "Cancel"}
            </Button>
            <Button type="submit" disabled={message === null || sending}>
              {sending ? "Sending…" : "Send new answer"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function QuestionFields({
  question,
  choice,
  environmentId,
  disabled,
  onChange,
}: {
  readonly question: OrchestrationV2UserInputQuestion;
  readonly choice: QuestionChoice;
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
  readonly onChange: (choice: QuestionChoice) => void;
}) {
  const id = useId();
  const multiple = question.multiSelect === true;
  const ownWords = question.allowCustomAnswer !== false;
  // Open from the start when the last answer was typed, or when there is nothing to pick.
  const [writing, setWriting] = useState(choice.words !== "" || question.options.length === 0);
  const images = useMemo(
    () => question.options.flatMap(({ image }) => (image ? [image] : [])),
    [question.options],
  );
  const urls = useAssetUrls(
    environmentId,
    useMemo(() => images.map(questionImageResource), [images]),
  );
  const options = question.options.map((option) => {
    const value = option.value ?? option.label;
    const url = option.image ? (urls[images.indexOf(option.image)] ?? null) : null;
    return (
      <label
        key={value}
        className="flex cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent/50"
      >
        {multiple ? (
          <Checkbox
            className="mt-0.5"
            checked={choice.options.includes(value)}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onChange({
                ...choice,
                options: checked
                  ? [...choice.options, value]
                  : choice.options.filter((picked) => picked !== value),
              })
            }
          />
        ) : (
          <Radio className="mt-0.5" value={value} />
        )}
        <span className="flex min-w-0 flex-1 flex-col text-sm">
          <span className="font-medium leading-snug wrap-anywhere">{option.label}</span>
          {option.description && option.description !== option.label ? (
            <span className="text-2xs text-secondary-label leading-snug wrap-anywhere">
              {option.description}
            </span>
          ) : null}
        </span>
        {url === null ? null : (
          <img src={url} alt="" className="h-10 w-16 shrink-0 rounded-md object-contain" />
        )}
      </label>
    );
  });
  const words = (
    <Textarea
      size="sm"
      aria-label="Your own answer"
      placeholder="Your own answer"
      maxLength={WORDS_MAX}
      disabled={disabled}
      value={choice.words}
      onChange={(event) =>
        onChange({ options: multiple ? choice.options : [], words: event.target.value })
      }
    />
  );
  return (
    <div className="flex flex-col gap-1.5" role="group" aria-labelledby={`${id}-question`}>
      <div id={`${id}-question`}>
        <ChatMarkdown text={question.question} cwd={undefined} className="text-foreground/90" />
      </div>
      {question.options.length === 0 ? (
        words
      ) : multiple ? (
        <div className="-mx-2 flex flex-col">
          {options}
          {ownWords ? <div className="px-2 pt-1.5">{words}</div> : null}
        </div>
      ) : (
        <RadioGroup
          className="-mx-2"
          aria-labelledby={`${id}-question`}
          disabled={disabled}
          value={writing ? OWN_WORDS : (choice.options[0] ?? null)}
          onValueChange={(value) => {
            const own = value === OWN_WORDS;
            setWriting(own);
            onChange({ options: own ? [] : [value as string], words: own ? choice.words : "" });
          }}
        >
          <div className="flex flex-col">
            {options}
            {ownWords ? (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent/50">
                <Radio className="mt-0.5" value={OWN_WORDS} />
                <span className="font-medium text-sm leading-snug">Something else</span>
              </label>
            ) : null}
            {ownWords && writing ? <div className="px-2 ps-8.5 pt-1">{words}</div> : null}
          </div>
        </RadioGroup>
      )}
    </div>
  );
}
