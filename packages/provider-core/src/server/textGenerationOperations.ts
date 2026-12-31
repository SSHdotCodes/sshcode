/**
 * The text generation operations every provider shares. A provider supplies a
 * runner that sends one prompt and decodes the reply; prompts, linked source
 * control context, and output sanitizing live here so providers cannot drift
 * on them.
 *
 * @module textGeneration/TextGenerationOperations
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type ChatAttachment, type ModelSelection, TextGenerationError } from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type { ProviderTextGeneration } from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildChatTabsPrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export type Operation = keyof ProviderTextGeneration;

/** One prompt for a provider to run. */
export interface Request<
  S extends Schema.Top,
  O extends Operation = Exclude<Operation, "generateOverviewBriefing" | "findLinks">,
> {
  readonly operation: O;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  /** The user's attachments, already listed in the prompt. Providers that accept images send them. */
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /**
   * Set when the model must investigate `cwd` before answering: it may read files and run
   * read-only commands there, over as many turns as it needs, and must change nothing. Absent,
   * the prompt carries everything and the model runs with no tools at all. A runner that cannot
   * guarantee read-only tools fails rather than answering blind.
   */
  readonly investigate?: { readonly timeoutMs: number } | undefined;
}

/** How long an investigating run may take; a large change needs far longer than a title. */
const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

/** The refusal a runner gives when it has no read-only tool mode to investigate with. */
export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot look through a project without changing it. Choose another review guide model, or source control writer model when none is set.`,
  });

/** Runs one request and decodes the reply as its `outputSchema`. */
export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const OVERVIEW_BRIEFING_INSTRUCTIONS =
  "Write what is happening now in the owner's SSHCode chats in one or two short sentences of at most 30 words, not counting links. Use only the supplied chat digest. Lead with what needs the owner, then what is running or just finished, with specific outcomes. Plain words, no labels or headings. Copy the supplied chat links exactly. When nothing matters, say All quiet.";

const FoundLinks = Schema.Struct({ links: Schema.Array(Schema.String) });

/** For a runner that lets this operation, and no other, search the web. */
export const findLinks =
  (
    run: <S extends Schema.Top>(
      request: Request<S, "findLinks">,
    ) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>,
  ): NonNullable<ProviderTextGeneration["findLinks"]> =>
  (input) =>
    run({ operation: "findLinks", ...input, outputSchema: FoundLinks });

const OverviewBriefingOutput = Schema.Struct({
  output: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(800)),
});

export const overviewBriefing =
  (
    run: <S extends Schema.Top>(
      request: Request<S, "generateOverviewBriefing">,
    ) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>,
  ): NonNullable<ProviderTextGeneration["generateOverviewBriefing"]> =>
  (input) =>
    run({
      operation: "generateOverviewBriefing",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      outputSchema: OverviewBriefingOutput,
      prompt: input.digest,
    });

/**
 * For a runner with no read-only tool mode: it answers prompts that carry everything, and
 * refuses an investigation rather than answering one blind.
 */
export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

/** Decodes the JSON object in a text reply, which models often wrap in prose. */
export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S, Operation>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  // Each request builds its own output schema, so the decoder cannot be hoisted.
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider}'s answer could not be used. Try again.`,
          cause,
        }),
    ),
  );
};

/** The text generation service over `run`. `name` prefixes each operation's span. */
export function fromRunner(name: string, run: Runner): ProviderTextGeneration {
  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        previousTitle: input.previousTitle,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        pictures: input.pictures,
        tabs: input.tabs,
      }),
    });
    // Present only when pictures or tabs were offered.
    const picked: unknown = "icon" in generated ? generated.icon : undefined;
    const icon = typeof picked === "string" ? picked.trim() : "";
    const tab: unknown = "tab" in generated ? generated.tab : undefined;
    return {
      title: sanitizeThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
      ...(icon ? { icon } : {}),
      ...(typeof tab === "string" ? { tab: tab.trim() } : {}),
    };
  });

  const generateChatTabs: ProviderTextGeneration["generateChatTabs"] = Effect.fn(
    `${name}.generateChatTabs`,
  )(function* (input) {
    return yield* run({
      operation: "generateChatTabs",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildChatTabsPrompt(input),
    });
  });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS },
      ...buildReviewGuidePrompt(input),
    });
  });

  return {
    rewriteProse: (input) =>
      run({
        operation: "rewriteProse",
        cwd: input.cwd,
        prompt: input.prompt,
        modelSelection: input.modelSelection,
        outputSchema: Schema.Struct({ output: Schema.String }),
      }),
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateChatTabs,
    generateReviewGuide,
  } satisfies ProviderTextGeneration;
}
