import * as QaSandbox from "../../../preview/QaSandbox.ts";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { type Tool } from "effect/ai";
import {
  INCOGNITO_BROWSER_PROFILE_ID,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  PreviewAutomationInvalidSelectorError,
  type PreviewAutomationActInput,
  OrchestratorMcpFailure,
  type ThreadId,
  type PreviewAutomationOperation,
  type PreviewAutomationWaitForInput,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSelectResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  type PreviewAutomationTabTargetInput,
  type PreviewTabId,
} from "@t3tools/contracts";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { isBlank } from "../../repairToolInput.ts";
import { toolInputAdvice } from "../../toolInputAdvice.ts";
import {
  assertFullAccess,
  type Caller,
  type CallerThreadAccess,
  callerThreadAccess,
  callerThreadAccessById,
  refuseRestrictedCaller,
} from "../../threadAccess.ts";
import { captureCallerSteer, raceWithSteer, STEER_NOTICE } from "../../McpSteerWait.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as BrowserObservations from "../../../preview/BrowserObservations.ts";
import * as AnswerSoon from "../../../utils/answerSoon.ts";
import { agentStatus, agentTab } from "./answers.ts";
import { PreviewSnapshotTool, PreviewSnapshotToolkit, PreviewStandardToolkit } from "./tools.ts";

/**
 * Collapses the `show` alias onto `open` and defaults tab reuse.
 *
 * Deliberately leaves an unstated `open` unstated. Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
export function normalizePreviewOpenInput(
  input: PreviewAutomationOpenInput,
): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const RESTRICTED_INCOGNITO_PROFILE = {
  id: INCOGNITO_BROWSER_PROFILE_ID,
  name: "Incognito",
  incognito: true,
} as const;

const isPreviewStatusResult = (value: unknown): value is PreviewAutomationStatus =>
  typeof value === "object" &&
  value !== null &&
  "available" in value &&
  "visible" in value &&
  "tabId" in value;

const sanitizeRestrictedStatus = (status: PreviewAutomationStatus): PreviewAutomationStatus => {
  const ownTabs = status.tabs?.filter((tab) => tab.ownedByCaller === true);
  const ownsSelectedTab = status.tabId !== null && status.control?.ownedByCaller === true;
  const profiles = [RESTRICTED_INCOGNITO_PROFILE];
  const base: PreviewAutomationStatus = {
    ...status,
    profiles,
    defaultProfileId: INCOGNITO_BROWSER_PROFILE_ID,
    ...(ownTabs === undefined ? {} : { tabs: ownTabs }),
  };
  if (ownsSelectedTab || status.tabId === null) return base;
  const {
    control: _control,
    viewportSetting: _viewportSetting,
    viewport: _viewport,
    ...withoutTabDetails
  } = base;
  return {
    ...withoutTabDetails,
    visible: false,
    tabId: null,
    url: null,
    title: null,
    loading: false,
    ...(status.dialog === undefined ? {} : { dialog: null }),
    ...(status.fileChooser === undefined ? {} : { fileChooser: null }),
    ...(status.downloads === undefined ? {} : { downloads: [] }),
  };
};

const resolvePreviewAccess = (
  scope: McpInvocationContext.McpInvocationScope,
  caller?: Caller,
): Effect.Effect<
  CallerThreadAccess,
  OrchestratorMcpFailure,
  ThreadManagementService.ThreadManagementService
> =>
  Effect.gen(function* () {
    if (caller !== undefined) {
      return yield* callerThreadAccess(caller.threads, caller.caller);
    }
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* callerThreadAccessById(threads, scope.thread?.threadId);
  });

const normalizeStatusPageUrl = (url: string | null | undefined): string | undefined =>
  url && /^https?:\/\//i.test(url) && url.length <= 4096 ? url : undefined;

/** Where the tab is now, and the dialog that holds its page, if one is open. */
const readPage = Effect.fn("PreviewToolkit.readPage")(function* (
  scope: McpInvocationContext.McpThreadInvocationScope,
  restrictedCaller: boolean,
  tabId?: PreviewTabId,
) {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const rawPage = yield* broker
    .invoke<PreviewAutomationStatus>({
      scope,
      operation: "status",
      input: {},
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(restrictedCaller ? { restrictedCaller: true } : {}),
      ...(tabId === undefined ? {} : { tabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  const page =
    restrictedCaller && isPreviewStatusResult(rawPage)
      ? sanitizeRestrictedStatus(rawPage)
      : rawPage;
  const url = normalizeStatusPageUrl(page?.url);
  return {
    ...(url === undefined ? {} : { url }),
    ...(page?.dialog ? { dialog: page.dialog } : {}),
  };
});

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
  options?: {
    readonly caller?: Caller;
    readonly access?: CallerThreadAccess;
    readonly skipStatusUrl?: boolean;
    readonly updateCurrentTab?: false;
  },
): Effect.fn.Return<
  { result: A; url?: string; notice?: string; targetTabId?: PreviewTabId | undefined },
  import("@t3tools/contracts").PreviewAutomationError | OrchestratorMcpFailure,
  | McpInvocationContext.McpInvocationContext
  | ThreadManagementService.ThreadManagementService
  | PreviewAutomationBroker.PreviewAutomationBroker
  | QaSandbox.QaSandbox
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const access = options?.access ?? (yield* resolvePreviewAccess(scope, options?.caller));
  const restrictedCaller = access.restricted;
  let effectiveInput = input;
  if (restrictedCaller && operation === "open" && typeof input === "object" && input !== null) {
    const openInput = input as PreviewAutomationOpenInput;
    if (
      openInput.profileId !== undefined &&
      openInput.profileId.trim().toLowerCase() !== INCOGNITO_BROWSER_PROFILE_ID
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Browser profiles are not available in a linked chat; use an isolated incognito tab.",
      });
    }
    effectiveInput = { ...openInput, profileId: INCOGNITO_BROWSER_PROFILE_ID };
  }
  const qa = yield* QaSandbox.QaSandbox;
  yield* qa.touch(scope);
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  let targetTabId = tabId;
  const reload: { notice?: string } = {};
  const rawResult = yield* broker.invoke<A>({
    onReload: () => {
      reload.notice =
        "Page reloaded after restart. Scroll, form text and in-memory logins were lost.";
    },
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    ...(options?.updateCurrentTab === false ? { updateCurrentTab: false } : {}),
    scope,
    operation,
    input: effectiveInput,
    ...(restrictedCaller ? { restrictedCaller: true } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  const result =
    restrictedCaller && isPreviewStatusResult(rawResult)
      ? (sanitizeRestrictedStatus(rawResult) as A)
      : rawResult;
  if (operation === "snapshot" && typeof result === "object" && result !== null) {
    return {
      result: {
        ...result,
        ...reload,
        ...(targetTabId === undefined ? {} : { tabId: targetTabId }),
      },
    };
  }
  // status, open, navigate, and dialog already return PreviewAutomationStatus (including url).
  if (["status", "open", "navigate", "dialog"].includes(operation)) {
    return { result, ...reload, targetTabId };
  }
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  if (options?.skipStatusUrl) return { result, ...reload, targetTabId: tabId ?? statusTabId };
  const { url } = yield* readPage(scope, restrictedCaller, statusTabId);
  return {
    result,
    ...reload,
    ...(url === undefined ? {} : { url }),
    targetTabId: statusTabId,
  };
});

type Observations = BrowserObservations.BrowserObservations["Service"];

/** The page's address, once per place: an agent that evaluates ten times on a page reads it once. */
const newUrl = (
  observations: Observations,
  tabId: string | undefined,
  url: string | undefined,
  title?: string | undefined,
) =>
  Effect.flatMap(McpInvocationContext.McpInvocationContext, ({ requestNamespace }) =>
    Effect.map(observations.newUrl(requestNamespace, tabId, url, title), (fresh) =>
      fresh === undefined ? {} : { url: fresh },
    ),
  );

/** An answer with nothing in it still says that the call worked. */
const done = <A extends object>(answer: A): A | { readonly ok: true } =>
  Object.keys(answer).length === 0 ? { ok: true } : answer;

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
  options?: {
    readonly caller?: Caller;
    readonly access?: CallerThreadAccess;
  },
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId, options).pipe(
    Effect.map(({ result, url, notice }) => ({
      ...result,
      ...(notice ? { notice } : {}),
      ...(url === undefined ? {} : { url }),
    })),
  );
};

export const waitForPreview = Effect.fn("PreviewToolkit.waitFor")(function* (
  input: PreviewAutomationWaitForInput,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const steer = yield* captureCallerSteer(scope);
  const result = yield* raceWithSteer(
    Effect.suspend(() => {
      const { tabId, ...condition } = input;
      return invoke<object>("waitFor", condition, input.timeoutMs, tabId);
    }),
    steer,
  );
  if (Option.isNone(result)) return { notice: STEER_NOTICE };
  const { result: _matched, ...page } = result.value;
  return page;
});

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);

const runPreviewAct = (
  { action, ...input }: PreviewAutomationActInput,
  options: { readonly caller: Caller; readonly access: CallerThreadAccess },
) =>
  Effect.gen(function* () {
    if (action === "upload") {
      yield* assertFullAccess(
        options.caller,
        "Uploading local files through the preview browser requires full-access/default mode.",
      );
    }
    // The shared schema includes fields for other actions. Dropping a target
    // here could send text or a key to whatever happens to have focus.
    const fields = PreviewAutomationActInputs[action].fields;
    const extra = Object.entries(input).find(
      ([key, value]) => !Object.hasOwn(fields, key) && !isBlank(value),
    )?.[0];
    if (extra !== undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          action === "press"
            ? "Press uses the focused element, so click the target first and send key with optional modifiers."
            : action === "type"
              ? "Type takes text and an optional locator or selector, so click first to target coordinates."
              : `Remove ${extra} from ${action} or choose another action.`,
      });
    const decoded = yield* decodeActInput[action](input).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              cause.message === "Provide exactly one target."
                ? "Send just one target (locator, selector, or both x and y)."
                : toolInputAdvice("preview_act", cause.message),
          }),
      ),
    );
    const { tabId, ...operationInput } = decoded;
    return yield* invoke<object>(
      action,
      operationInput,
      "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
      tabId,
      { ...options, skipStatusUrl: true },
    );
  });

const UploadedRecordingArtifact = Schema.Struct({
  ...PreviewAutomationRecordingArtifact.fields,
  uploadedAttachmentId: Schema.optional(Schema.String),
});
const decodeUploadedRecordingArtifact = Schema.decodeUnknownEffect(UploadedRecordingArtifact);

export const claimPreviewRecording = Effect.fn("PreviewToolkit.claimRecording")(function* (
  threadId: ThreadId,
  response: unknown,
) {
  const artifact = yield* decodeUploadedRecordingArtifact(response).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewAutomationRecordingTransferError({
          threadId,
          cause,
        }),
    ),
  );
  if (!artifact.uploadedAttachmentId) {
    return yield* new PreviewAutomationRecordingDesktopUpdateRequiredError({ threadId });
  }
  const config = yield* ServerConfig.ServerConfig;
  const uuid = parseAttachmentUuid(artifact.uploadedAttachmentId);
  const extension = parseAttachmentFileExtension(artifact.uploadedAttachmentId);
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`;
  if (!uuid || !extension || !threadSegment || artifact.uploadedAttachmentId !== pendingId) {
    return yield* new PreviewAutomationRecordingTransferError({
      threadId,
    });
  }
  // The same completed upload can be returned to overlapping stop requests.
  const finalId = `${threadSegment}-${uuid}-${extension}`;
  const currentPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${pendingId}.${extension}`,
  });
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${finalId}.${extension}`,
  });
  if (!currentPath || !finalPath) {
    return yield* new PreviewAutomationRecordingTransferError({ threadId });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const validateFile = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail(
        (stat) =>
          stat.type === "File" &&
          Number(stat.size) === artifact.sizeBytes &&
          artifact.sizeBytes > 0 &&
          artifact.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        () => new PreviewAutomationRecordingTransferError({ threadId }),
      ),
    );
  yield* Effect.gen(function* () {
    yield* validateFile(currentPath);
    yield* fileSystem.rename(currentPath, finalPath);
  }).pipe(
    // Another stop may already have claimed this exact upload for this thread.
    Effect.catchIf(
      (cause) =>
        cause._tag !== "PreviewAutomationRecordingTransferError" &&
        cause.reason._tag === "NotFound",
      () => validateFile(finalPath),
    ),
    Effect.mapError((cause) => new PreviewAutomationRecordingTransferError({ threadId, cause })),
  );
  const { uploadedAttachmentId: _uploadedAttachmentId, ...recording } = artifact;
  return { ...recording, id: finalId, path: finalPath };
});

/** A tab after `open`, `navigate`, `dialog` or `status`, whose address the agent now has. */
const tabAnswer = <A>(
  observations: Observations,
  operation: "open" | "navigate" | "dialog" | "status",
  { tabId, ...input }: PreviewAutomationTabTargetInput,
  options: { readonly timeoutMs?: number | undefined; readonly caller?: Caller },
  describe: (status: PreviewAutomationStatus) => A,
) =>
  invoke<PreviewAutomationStatus>(
    operation,
    input,
    options.timeoutMs,
    tabId,
    options.caller === undefined ? undefined : { caller: options.caller },
  ).pipe(
    Effect.tap(({ result }) =>
      newUrl(
        observations,
        result.tabId ?? undefined,
        normalizeStatusPageUrl(result.url),
        result.title ?? undefined,
      ),
    ),
    Effect.map(({ result, notice }) => describe(notice ? { ...result, notice } : result)),
  );

/** What an action answers besides its effect: a reload it went through and a page it moved to. */
const aside = (
  observations: Observations,
  { url, notice, targetTabId }: { url?: string; notice?: string; targetTabId?: string | undefined },
) =>
  Effect.map(newUrl(observations, targetTabId, url), (fresh) => ({
    ...(notice ? { notice } : {}),
    ...fresh,
  }));

const makeHandlers = (observations: Observations) =>
  ({
    qa_sandbox: McpToolAccess.actsAsCaller((input, caller) =>
      Effect.gen(function* () {
        yield* refuseRestrictedCaller(
          caller.threads,
          caller.caller,
          "QA sandboxes are not available in a linked chat.",
        );
        if (input.action === "start") {
          yield* assertFullAccess(
            caller,
            "Starting a QA sandbox requires full-access/default mode.",
          );
        }
        const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
        return yield* (yield* QaSandbox.QaSandbox).run(scope, input);
      }),
    ),
    preview_dialog: McpToolAccess.actsAsCaller((input, caller) =>
      tabAnswer(observations, "dialog", input, { caller }, (status) =>
        agentTab(status, { named: input.tabId !== undefined, viewport: false }),
      ),
    ),
    preview_status: McpToolAccess.readsAsCaller((input) =>
      tabAnswer(observations, "status", input ?? {}, {}, (status) =>
        agentStatus(status, input?.tabId),
      ),
    ),
    preview_open: McpToolAccess.actsAsCaller((input, caller) =>
      tabAnswer(observations, "open", normalizePreviewOpenInput(input), { caller }, (status) =>
        agentTab(status, { named: false, viewport: true }),
      ),
    ),
    preview_navigate: McpToolAccess.actsAsCaller((input, caller) =>
      tabAnswer(observations, "navigate", input, { caller, timeoutMs: input.timeoutMs }, (status) =>
        agentTab(status, { named: input.tabId !== undefined, viewport: false }),
      ),
    ),
    preview_resize: McpToolAccess.actsAsCaller(({ tabId, ...input }, caller) =>
      Effect.gen(function* () {
        const resized = yield* invoke<PreviewAutomationResizeResult>(
          "resize",
          input,
          input.timeoutMs,
          tabId,
          { caller },
        );
        return { viewport: resized.result.viewport, ...(yield* aside(observations, resized)) };
      }),
    ),
    preview_set_appearance: McpToolAccess.actsAsCaller(({ tabId, ...input }, caller) =>
      invoke<PreviewAutomationSetColorSchemeResult>("setColorScheme", input, undefined, tabId, {
        caller,
      }).pipe(
        Effect.flatMap((set) => aside(observations, set)),
        Effect.map(done),
      ),
    ),
    preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, ...input }, caller) =>
      Effect.gen(function* () {
        const evaluated = yield* invoke<unknown>("evaluate", input, undefined, tabId, { caller });
        return { value: evaluated.result ?? null, ...(yield* aside(observations, evaluated)) };
      }),
    ),
    preview_wait_for: McpToolAccess.readsAsCaller((input) =>
      waitForPreview(input).pipe(
        Effect.catchTags({
          PreviewAutomationInvalidSelectorError: (error) => recoverStaleRef(observations, error),
        }),
        Effect.flatMap((waited) => aside(observations, waited)),
        Effect.map(done),
      ),
    ),
  }) satisfies Omit<
    McpToolAccess.Handlers<typeof PreviewStandardToolkit.tools>,
    "preview_act" | "preview_recording_start" | "preview_recording_stop"
  >;

const snapshotHandler = McpToolAccess.readsAsCaller(
  (input: Tool.Parameters<typeof PreviewSnapshotTool>) => {
    const { includeImage, save, ...operationInput } = input ?? {};
    return invokeTargeted<PreviewAutomationSnapshot>("snapshot", {
      ...operationInput,
      captureScreenshot: includeImage === true || save === true,
    });
  },
);

type RecordingStopResult = PreviewAutomationRecordingArtifact & { readonly url?: string };
type RecordingStopError =
  | Effect.Error<ReturnType<typeof invoke>>
  | Effect.Error<ReturnType<typeof claimPreviewRecording>>;

/** Saving a long recording can take two minutes, which no caller waits for. */
const makeRecordingHandlers = Effect.gen(function* () {
  // A recording nobody waited for is on disk, so the next call still gets it.
  const stopSoon = yield* AnswerSoon.make<RecordingStopResult, RecordingStopError>({
    keep: () => true,
    keepFor: "10 minutes",
  });
  // Recordings started per tab: a stop of a newer one never gets the older one's file.
  const starts = new Map<string, number>();
  const keyOf = (threadId: ThreadId, tabId: string | undefined) => `${threadId}\n${tabId ?? ""}`;
  const countStart = (key: string) => starts.set(key, (starts.get(key) ?? 0) + 1);
  return {
    preview_recording_start: McpToolAccess.actsAsCaller(
      (input: PreviewAutomationTabTargetInput | undefined, caller) =>
        Effect.gen(function* () {
          const { threadId } = (yield* McpInvocationContext.requireThreadMcpCapability("preview"))
            .thread;
          const status = yield* invokeTargeted<PreviewAutomationRecordingStatus>(
            "recordingStart",
            input ?? {},
            undefined,
            { caller },
          );
          countStart(keyOf(threadId, status.tabId));
          countStart(keyOf(threadId, undefined));
          return status;
        }),
    ),
    preview_recording_stop: McpToolAccess.actsAsCaller(
      (input: PreviewAutomationTabTargetInput, caller) =>
        Effect.gen(function* () {
          const { threadId } = (yield* McpInvocationContext.requireThreadMcpCapability("preview"))
            .thread;
          const { tabId, ...operationInput } = input;
          const key = keyOf(threadId, tabId);
          return yield* stopSoon({
            key,
            version: String(starts.get(key) ?? 0),
            work: Effect.gen(function* () {
              const response = yield* invoke<unknown>(
                "recordingStop",
                { ...operationInput, transferToEnvironment: true },
                PREVIEW_RECORDING_STOP_TIMEOUT_MS,
                tabId,
                { caller },
              );
              const artifact = yield* claimPreviewRecording(threadId, response.result);
              return { ...artifact, ...(response.url === undefined ? {} : { url: response.url }) };
            }),
            still: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message:
                    "The recording is still being saved. It goes on; call preview_recording_stop again to get it.",
                }),
              ),
          });
        }),
    ),
  };
});

// Long enough for a settled page, short enough not to hold an action's reply.
const ACTION_CHANGE_SNAPSHOT_TIMEOUT_MS = 2_000;

const recoverStaleRef = (
  observations: Observations,
  error: PreviewAutomationInvalidSelectorError,
  access?: CallerThreadAccess,
) =>
  Effect.gen(function* () {
    if (!error.staleRef) return yield* error;
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const page = yield* invoke<PreviewAutomationSnapshot>(
      "snapshot",
      { captureScreenshot: false, mode: "compact" },
      ACTION_CHANGE_SNAPSHOT_TIMEOUT_MS,
      error.tabId,
      access === undefined ? undefined : { access },
    ).pipe(
      Effect.flatMap(({ result: snapshot }) =>
        observations.observe(invocation.requestNamespace, snapshot, {
          mode: "compact",
          maxChars: 3_000,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    return yield* new PreviewAutomationInvalidSelectorError({
      ...error,
      // Error.cause is non-enumerable, but the failure schema requires it.
      cause: error.cause,
      ...(page === undefined ? {} : { page: { ...page } }),
    });
  });

/**
 * preview_act, plus what the action changed on a tab the caller has observed,
 * so an agent doesn't spend a turn on a snapshot after every click.
 */
const previewActWithPageChange = (observations: Observations) =>
  McpToolAccess.actsAsCaller((payload: PreviewAutomationActInput, caller) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const access = yield* resolvePreviewAccess(scope, caller);
      // A popup or concurrent call can change the current tab before the snapshot.
      const {
        result,
        notice,
        targetTabId: target,
      } = yield* runPreviewAct(payload, {
        caller,
        access,
      }).pipe(
        Effect.catchTags({
          PreviewAutomationInvalidSelectorError: (error) =>
            recoverStaleRef(observations, error, access),
        }),
      );
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const mode =
        target === undefined
          ? undefined
          : yield* observations.actionMode(invocation.requestNamespace, target);
      const page = yield* invoke<PreviewAutomationSnapshot>(
        "snapshot",
        { captureScreenshot: false, ...(mode === undefined ? {} : { mode }) },
        ACTION_CHANGE_SNAPSHOT_TIMEOUT_MS,
        target,
        { access, updateCurrentTab: false },
      ).pipe(
        Effect.flatMap(({ result: snapshot }) =>
          observations
            .observeActionChange(invocation.requestNamespace, snapshot)
            .pipe(
              Effect.flatMap((observed) =>
                observed !== undefined
                  ? Effect.succeed(observed)
                  : newUrl(
                      observations,
                      snapshot?.tabId ?? target,
                      typeof snapshot?.url === "string" &&
                        snapshot.url.length > 0 &&
                        snapshot.url.length <= 4096
                        ? snapshot.url
                        : undefined,
                    ),
              ),
            ),
        ),
        // The action already succeeded; if the post-action snapshot fails or times out,
        // fall back to a lightweight status read so a navigation URL or a dialog is still not lost.
        Effect.catch(() =>
          Effect.gen(function* () {
            const { url, ...page } = yield* readPage(scope, access.restricted, target);
            return { ...page, ...(yield* newUrl(observations, target, url)) };
          }),
        ),
      );
      // Of what the browser reports, only what a select chose is an answer.
      const { selected } = (result ?? {}) as Partial<PreviewAutomationSelectResult>;
      return done({
        ...(selected === undefined ? {} : { selected }),
        ...(notice ? { notice } : {}),
        ...(Object.keys(page).length === 0 ? {} : { page }),
      });
    }),
  );

export const layerStandard = McpToolAccess.toLayer(
  PreviewStandardToolkit,
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    return {
      ...makeHandlers(observations),
      ...(yield* makeRecordingHandlers),
      preview_act: previewActWithPageChange(observations),
    };
  }),
);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot: snapshotHandler,
});
