import { parseKeptWorktreePaths } from "@t3tools/contracts";
import {
  privateNameNow,
  usePrivacyLabel,
  usePrivacyMode,
  usePrivateComputers,
} from "../../hooks/usePrivacyMode";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { SearchIndexSettings } from "./SearchIndexSettings";
import type {
  StorageCleanupReport,
  StorageCleanupSettings,
  StorageCleanupInput,
  WorktreeCleanupRules,
  ExecutionEnvironmentPlatformOs,
  ServerSettings,
} from "@t3tools/contracts";
import { isFullPath, isRootFolder } from "@t3tools/shared/path";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { Fragment, useMemo, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { commandFailureMessage } from "../../state/settingSaveNotice";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

import { useRefusedText } from "./refusedSettings";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { DataFolderSettings } from "./DataFolderSettings";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsGroup } from "./SettingsGroup";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { searchableSetting } from "./settingsSearch";
import {
  useClearScopedSettings,
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/**
 * The setting is a path on each server it applies to, so its example follows their OS: a drive
 * letter only for Windows.
 */
function worktreesLocationExample(
  oses: ReadonlyArray<ExecutionEnvironmentPlatformOs | undefined>,
): string {
  const windows = oses.filter((os) => os === "windows").length;
  return windows === 0
    ? "such as ~/worktrees"
    : windows === oses.length
      ? "on any drive, such as D:\\worktrees"
      : "such as ~/worktrees, or D:\\worktrees on Windows";
}

export function worktreesLocationDescription(
  oses: ReadonlyArray<ExecutionEnvironmentPlatformOs | undefined>,
): string {
  return `Folder where new worktrees are created, ${worktreesLocationExample(oses)}. Existing worktrees stay where they are. Leave it empty to use SSHCode's own folder.`;
}

function WorktreesDirectoryRow() {
  const { scope, environments, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["worktreesDirectory"]);
  const fieldKey = JSON.stringify([
    "worktreesDirectory",
    scope.kind,
    environments.map((entry) => entry.environmentId).sort(),
  ]);
  const [refusedText, setRefusedText] = useRefusedText(fieldKey);
  if (
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.worktreesDirectory !== true,
    )
  )
    return null;

  const oses = connectedEnvironments.map(
    (environment) => environment.serverConfig?.environment.platform.os,
  );
  return (
    <SettingsRow
      {...searchableSetting("storage-worktrees-location")}
      description={worktreesLocationDescription(oses)}
      status={
        refusedText !== null ? (
          <span role="alert" className="text-destructive">
            Not saved. Enter the full path of a folder, {worktreesLocationExample(oses)}.
          </span>
        ) : undefined
      }
      serverScoped
      settingKeys={["worktreesDirectory"]}
      resetAction={
        mixed || settings.worktreesDirectory !== "" ? (
          <SettingResetButton
            label="worktree location"
            onClick={() => {
              setRefusedText(null);
              updateSettings({ worktreesDirectory: "" });
            }}
          />
        ) : null
      }
      control={
        <DraftInput
          key={fieldKey}
          size="sm"
          aria-label="Worktree location"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={mixed ? "Mixed" : "Default"}
          aria-invalid={refusedText !== null || undefined}
          value={refusedText ?? (mixed ? "" : settings.worktreesDirectory)}
          onCommit={(next) => {
            const folder = next.trim();
            const refused = folder !== "" && (!isFullPath(folder) || isRootFolder(folder));
            setRefusedText(refused ? next : null);
            if (!refused) updateSettings({ worktreesDirectory: folder });
          }}
        />
      }
    />
  );
}

function KeptWorktreeFilesRow() {
  const { environments, connectedEnvironments, targets } = useSettingsScope();
  const { storageCleanup } = useScopedSettings();
  const update = useUpdateScopedSettings();
  const hidden = usePrivacyMode();
  const key = JSON.stringify([
    "keptPaths",
    environments.map((entry) => entry.environmentId).sort(),
  ]);
  const [refused, setRefused] = useRefusedText(key);
  if (
    connectedEnvironments.some(
      (entry) => !entry.serverConfig?.environment.capabilities.worktreeKeptPaths,
    )
  )
    return null;
  const value = storageCleanup.keptPaths ?? "";
  const mixed = targets.some(({ settings }) => (settings.storageCleanup.keptPaths ?? "") !== value);
  const savedInvalid = !mixed && parseKeptWorktreePaths(value) === null;
  const invalid = refused !== null || savedInvalid;
  return (
    <SettingsRow
      {...searchableSetting("storage-kept-files")}
      description="Keep the whole worktree if any of these paths exist, even if Git ignores them. Separate paths with commas."
      serverScoped
      status={
        invalid && !hidden ? (
          <span role="alert">
            {refused !== null ? "Not saved. " : "Invalid saved rule. "}Use paths from the worktree
            root, without wildcards.
          </span>
        ) : mixed ? (
          "Mixed across selected computers"
        ) : undefined
      }
      control={
        hidden ? (
          "Names hidden"
        ) : (
          <DraftInput
            key={key}
            size="sm"
            aria-label="Keep worktrees containing"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={mixed ? "Mixed" : ".env, data/local.db"}
            aria-invalid={invalid || undefined}
            value={refused ?? (mixed ? "" : value)}
            onCommit={(text) => {
              const entries = parseKeptWorktreePaths(text);
              setRefused(entries ? null : text);
              if (entries) update({ storageCleanup: { keptPaths: entries.join(", ") } });
            }}
          />
        )
      }
    />
  );
}

function RetentionControl({
  label,
  enabled,
  mixed,
  value,
  onChange,
  minimum = 1,
}: {
  label: string;
  enabled: boolean;
  mixed: boolean;
  value: number | null;
  onChange: (value: number | null) => void;
  minimum?: number;
}) {
  const [draft, setDraft] = useState(value);
  const [savedValue, setSavedValue] = useState(value);
  if (savedValue !== value) {
    setSavedValue(value);
    setDraft(value);
  }

  return (
    <div className="flex items-center gap-3">
      {enabled ? (
        <NumberField
          value={draft}
          min={minimum}
          max={3650}
          step={1}
          size="sm"
          className="w-auto"
          onValueChange={setDraft}
          onValueCommitted={(next) => {
            if (next === null) setDraft(value);
            else {
              const days = Math.min(3650, Math.max(minimum, Math.round(next)));
              setDraft(days);
              onChange(days);
            }
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement
              disabled={value === null && draft === null}
              aria-label={`Decrease ${label}`}
            />
            <NumberFieldInput
              aria-label={`${label} in days`}
              placeholder={value === null ? "Mixed" : undefined}
              size={draft === null ? 5 : new Intl.NumberFormat().format(draft).length}
              className="field-sizing-content w-auto min-w-[1ch] grow-0 text-right"
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              days
            </span>
            <NumberFieldIncrement
              disabled={value === null && draft === null}
              aria-label={`Increase ${label}`}
            />
          </NumberFieldGroup>
        </NumberField>
      ) : (
        <span className="text-xs text-muted-foreground">Off</span>
      )}
      <Switch
        aria-label={label}
        checked={enabled}
        mixed={mixed}
        onCheckedChange={(next) => onChange(next ? 8 : null)}
      />
    </div>
  );
}

const KEEP_WHEN_LABELS = {
  "any-local-files": "Any local files",
  "uncommitted-changes": "Uncommitted changes",
  "tracked-changes": "Edited tracked files",
} as const;

function CleanupResults({
  report,
  environmentLabel,
  removeWorktree,
}: {
  report: StorageCleanupReport;
  environmentLabel: string | undefined;
  removeWorktree?: ((path: string) => void) | undefined;
}) {
  const privateLabel = usePrivacyLabel();
  return (
    <>
      {report.entries.map((entry, index) => {
        const folder =
          entry.threadId === null || report.maintenance !== undefined
            ? entry.path
            : entry.path?.split(/[\\/]/).findLast(Boolean);
        const name =
          entry.kind === "worktree"
            ? entry.path && folder
              ? privateLabel("Folder", entry.path, folder)
              : "Worktrees"
            : entry.kind === "logs"
              ? "Rotated logs"
              : "Browser artifacts";
        return (
          <SettingsRow
            key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
            title={environmentLabel ? `${environmentLabel}: ${name}` : name}
            description={
              <span
                className={`wrap-anywhere ${entry.outcome === "failed" ? "text-destructive" : ""}`}
              >
                {entry.threadTitle && entry.threadTitle !== name
                  ? `${privateLabel("Chat", entry.threadId ?? entry.threadTitle, entry.threadTitle)}. `
                  : ""}
                {entry.reason}
              </span>
            }
            control={
              <div className="flex items-center gap-3">
                {(entry.outcome === "removed" ||
                  (entry.outcome === "kept" && entry.bytes !== null)) && (
                  <span className="text-xs text-muted-foreground">
                    {[
                      entry.kind !== "worktree" && entry.files !== null
                        ? `${entry.files.toLocaleString()} ${entry.files === 1 ? "file" : "files"}`
                        : null,
                      entry.bytes !== null ? formatBytes(entry.bytes) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
                {entry.removable && entry.path !== null && removeWorktree && (
                  <Button
                    variant="destructive-outline"
                    size="sm"
                    onClick={() => removeWorktree(entry.path!)}
                  >
                    Remove worktree
                  </Button>
                )}
              </div>
            }
          />
        );
      })}
      {report.omittedCount > 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {environmentLabel ? `${environmentLabel}: ` : ""}
          {report.omittedCount.toLocaleString()} more{" "}
          {report.omittedCount === 1 ? "result" : "results"}.
        </p>
      )}
      {report.entries.length === 0 && report.omittedCount === 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {environmentLabel ? `${environmentLabel}: ` : ""}Nothing needed cleanup.
        </p>
      )}
    </>
  );
}

const listed = new Intl.ListFormat("en");

/** What a cleanup deletes on one computer by the rules that are on there, in the rules' words. */
function cleanupTargets(settings: ServerSettings): string[] {
  const days = (count: number) => (count === 1 ? "1 day" : `${count} days`);
  const worktrees = (rules: WorktreeCleanupRules) => [
    ...(rules.worktreeOnMerge ? ["merged worktrees"] : []),
    ...(rules.worktreeOnDelete ? ["worktrees of deleted chats"] : []),
    ...(rules.worktreeUnchanged ? ["unchanged worktrees"] : []),
    ...(rules.worktreeAfterDays === null
      ? []
      : [`worktrees inactive for ${days(rules.worktreeAfterDays)}`]),
    ...(rules.worktreeSettledAfterDays === null
      ? []
      : rules.worktreeSettledAfterDays === 0
        ? ["settled worktrees"]
        : [`worktrees settled for ${days(rules.worktreeSettledAfterDays)}`]),
  ];
  const { browserArtifactsAfterDays, logsAfterDays } = settings.storageCleanup;
  const ownRules = Object.values(settings.projectSettingsOverrides).filter(
    ({ worktreeCleanup }) =>
      worktreeCleanup?.mode === "custom" && worktrees(worktreeCleanup.rules).length > 0,
  ).length;
  return [
    ...worktrees(resolveWorktreeCleanup(settings, null)),
    ...(browserArtifactsAfterDays === null
      ? []
      : [`browser artifacts older than ${days(browserArtifactsAfterDays)}`]),
    ...(logsAfterDays === null ? [] : [`rotated logs older than ${days(logsAfterDays)}`]),
    ...(ownRules === 0
      ? []
      : [`worktrees by the own rules of ${ownRules === 1 ? "1 project" : `${ownRules} projects`}`]),
  ];
}

function CleanupSection() {
  const nowMs = useNowMinuteMs();
  const namesHidden = usePrivacyMode();
  const connectedEnvironments = usePrivateComputers(useSettingsScope().connectedEnvironments);
  // "delete", or a maintenance action and the computer it runs on.
  const [pending, setPending] = useState<string | null>(null);
  const run = useAtomCommand(serverEnvironment.runStorageCleanup);
  const supported = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.storageCleanupRun === true,
  );
  const state = useAtomValue(
    useMemo(
      () =>
        Atom.make((get) =>
          connectedEnvironments.flatMap((environment) => {
            if (environment.serverConfig?.environment.capabilities.storageCleanupRun !== true)
              return [];
            const query = get(
              serverEnvironment.storageCleanupReport({
                environmentId: environment.environmentId,
                input: {},
              }),
            );
            return [
              {
                environmentId: environment.environmentId,
                allowed: get(
                  serverEnvironment.runStorageCleanup.permissionAtom(environment.environmentId),
                ),
                report: query._tag === "Success" ? query.value : null,
                loading: query.waiting,
                failed: query._tag === "Failure",
              },
            ];
          }),
        ),
      [connectedEnvironments],
    ),
  );
  if (supported.length === 0) return null;
  // What an action did can name the worktree it removed.
  const lastAction = ({ maintenance, bytesFreed }: StorageCleanupReport) =>
    maintenance?.message === undefined
      ? `${formatBytes(bytesFreed)} recovered.`
      : namesHidden
        ? ""
        : maintenance.message;
  const summaries = supported.map((environment) => {
    const query = state.find((entry) => entry.environmentId === environment.environmentId);
    const report = query?.report ?? null;
    const settings = environment.serverConfig?.settings;
    // A review replaces the last run's report, with nothing in it that was done.
    const onlyReviewed =
      report?.maintenance !== undefined && report.maintenance.message === undefined;
    return {
      environment,
      report,
      allowed: query?.allowed === true,
      deletes: settings ? cleanupTargets(settings) : [],
      description: report
        ? onlyReviewed
          ? `Storage reviewed ${formatRelativeTimeLabel(report.finishedAt, nowMs)}. Nothing was deleted.`
          : `Last run ${formatRelativeTimeLabel(report.finishedAt, nowMs)}. ${lastAction(report)}${report.counts.failed > 0 ? ` ${report.counts.failed} ${report.counts.failed === 1 ? "item" : "items"} couldn't be removed.` : ""}`
        : query?.failed
          ? "Could not load the last run."
          : query?.loading
            ? "Loading last run…"
            : "Cleanup hasn't run yet.",
    };
  });
  const hasRules = summaries.some(({ deletes }) => deletes.length > 0);
  const selected = summaries.filter(({ allowed, deletes }) => allowed && deletes.length > 0);
  const reportFailure = (cause: unknown, label: string, review = false) => {
    const reason = commandFailureMessage(cause, "Try again.");
    const title =
      reason === null
        ? review
          ? "Storage review not confirmed"
          : "Cleanup not confirmed"
        : review
          ? "Could not review storage"
          : "Could not finish cleanup";
    toastManager.add({
      type: "error",
      title,
      description:
        reason === null ? `Check storage on ${label} before trying again.` : `${label}: ${reason}`,
      data: { whenNamesHidden: { description: "Check storage before trying again." } },
    });
  };
  const deleteNow = async () => {
    if (pending) return;
    setPending("delete");
    try {
      await Promise.all(
        selected.map(async ({ environment }) => {
          const result = await run({ environmentId: environment.environmentId, input: {} });
          if (result._tag === "Success") {
            const failures = result.value.entries.filter((entry) => entry.outcome === "failed");
            if (failures.length > 0)
              toastManager.add({
                type: "error",
                title: `Cleanup failed on ${environment.label}`,
                description: failures[0]!.reason,
                data: {
                  whenNamesHidden: {
                    title: "Cleanup failed",
                    description: "Check storage before trying again.",
                  },
                },
              });
          } else reportFailure(result.cause, environment.label);
        }),
      );
    } finally {
      setPending(null);
    }
  };
  const maintenance = async (
    environmentId: (typeof supported)[number]["environmentId"],
    input: StorageCleanupInput,
  ) => {
    if (pending) return;
    setPending(`${input.action}:${environmentId}`);
    try {
      const result = await run({ environmentId, input });
      if (result._tag === "Success") {
        const message = result.value.maintenance?.message;
        const { path } = input;
        if (message)
          toastManager.add({
            type: "success",
            title: path
              ? message.replace(path, () => privateNameNow("Folder", path, path))
              : message,
          });
      } else {
        const computer = supported.find((item) => item.environmentId === environmentId);
        reportFailure(result.cause, computer?.label ?? "this computer", input.action === "preview");
      }
    } finally {
      setPending(null);
    }
  };
  return (
    <SettingsSection id="storage-cleanup" title="Cleanup" variant="plain">
      {/* One card for the actions, like every other section; the last run folds below it. */}
      <div className="space-y-3">
        <SettingsGroup>
          <SettingsRow
            {...searchableSetting("storage-delete-now")}
            description={
              <span>
                {!hasRules
                  ? "Turn on a cleanup rule to use this."
                  : summaries.map(({ environment, allowed, deletes, description }) => (
                      <span key={environment.environmentId} className="block">
                        {connectedEnvironments.length > 1 ? `${environment.label}: ` : ""}
                        {!allowed
                          ? "Read-only. "
                          : deletes.length > 0
                            ? `Deletes ${listed.format(deletes)}. `
                            : "No rule is on. "}
                        {description}
                      </span>
                    ))}
                {connectedEnvironments
                  .filter((environment) => !supported.includes(environment))
                  .map((environment) => (
                    <span key={environment.environmentId} className="block">
                      {environment.label}: Update SSHCode to run cleanup here.
                    </span>
                  ))}
              </span>
            }
            control={
              <Button
                variant="outline"
                size="sm"
                disabled={pending !== null || selected.length === 0}
                onClick={() => void deleteNow()}
              >
                {pending === "delete" ? "Deleting…" : "Delete now"}
              </Button>
            }
          />
          {supported
            .filter(
              (environment) =>
                environment.serverConfig?.environment.capabilities.storageMaintenance === true,
            )
            .map((environment) => {
              const query = state.find(
                (entry) => entry.environmentId === environment.environmentId,
              );
              const review = query?.report?.maintenance;
              const database = review?.database;
              const disabled = pending !== null || !query?.allowed;
              return (
                <Fragment key={environment.environmentId}>
                  <SettingsRow
                    title={`${supported.length > 1 ? `${environment.label}: ` : ""}Review storage`}
                    description="Preview archived and orphan worktrees, queued messages older than 3 days with no live execution, and reclaimable database space. Previews expire after 10 minutes."
                    control={
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() =>
                          void maintenance(environment.environmentId, { action: "preview" })
                        }
                      >
                        {pending === `preview:${environment.environmentId}`
                          ? "Working…"
                          : "Review storage"}
                      </Button>
                    }
                  />
                  {review && (
                    <>
                      <SettingsRow
                        title="Cancel stale queued runs"
                        description={
                          review.staleQueuedRunCount === 1
                            ? "1 stale queued run. Cancelling keeps its message visible in conversation history."
                            : `${review.staleQueuedRunCount} stale queued runs. Cancelling keeps their messages visible in conversation history.`
                        }
                        control={
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={disabled || review.staleQueuedRunCount === 0}
                            onClick={() =>
                              void maintenance(environment.environmentId, {
                                action: "cancel-stale-queued-runs",
                                previewId: review.previewId,
                              })
                            }
                          >
                            {`Cancel ${review.staleQueuedRunCount} queued ${review.staleQueuedRunCount === 1 ? "run" : "runs"}`}
                          </Button>
                        }
                      />
                      <SettingsRow
                        title="Reclaim space"
                        description={
                          database
                            ? `Database: ${formatBytes(database.databaseBytes)}. Free pages: ${formatBytes(database.freelistBytes)}. WAL: ${formatBytes(database.walBytes)}. Estimated gain: up to ${formatBytes(database.estimatedGainBytes)}. Free disk: ${formatBytes(database.freeDiskBytes)}; required: ${formatBytes(database.requiredFreeBytes)} (includes temporary database copies and a safety margin). ${database.mode === "vacuum" ? "Rebuilds the database" : "Reclaims incremental free pages"} while writes wait. History is preserved.`
                            : "The space the database uses could not be read. Refresh the preview."
                        }
                        control={
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={disabled || !database?.canReclaim}
                            onClick={() =>
                              void maintenance(environment.environmentId, {
                                action: "reclaim-space",
                                previewId: review.previewId,
                              })
                            }
                          >
                            {pending === `reclaim-space:${environment.environmentId}`
                              ? "Working…"
                              : "Reclaim space"}
                          </Button>
                        }
                      />
                    </>
                  )}
                </Fragment>
              );
            })}
        </SettingsGroup>
        {summaries.some(({ report }) => report !== null) && (
          <FoldedSettingsSection
            id="storage-cleanup-last-run"
            title="Last run"
            headerPlacement="inside"
            summary={summaries
              .flatMap(({ environment, report }) =>
                report
                  ? [
                      `${connectedEnvironments.length > 1 ? `${environment.label}: ` : ""}${report.counts.removed} removed, ${report.counts.kept} kept${report.counts.failed > 0 ? `, ${report.counts.failed} failed` : ""}`,
                    ]
                  : [],
              )
              .join(" · ")}
          >
            {summaries.map(
              ({ environment, report }) =>
                report && (
                  <CleanupResults
                    key={environment.environmentId}
                    report={report}
                    environmentLabel={
                      connectedEnvironments.length > 1 ? environment.label : undefined
                    }
                    removeWorktree={
                      !pending &&
                      state.some(
                        (entry) =>
                          entry.environmentId === environment.environmentId && entry.allowed,
                      ) &&
                      report.maintenance
                        ? (path) =>
                            void maintenance(environment.environmentId, {
                              action: "remove-worktree",
                              path,
                              previewId: report.maintenance!.previewId,
                            })
                        : undefined
                    }
                  />
                ),
            )}
          </FoldedSettingsSection>
        )}
      </div>
    </SettingsSection>
  );
}

export function StorageSettingsPanel() {
  const { scope, environments, connectedEnvironments, targets, target } = useSettingsScope();
  const scopedSettings = useScopedSettings();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const settings = {
    ...scopedSettings.storageCleanup,
    ...resolveWorktreeCleanup(scopedSettings, null),
  };
  const projectMode = (entry: ScopedSettingsTarget | null) =>
    entry?.sources.worktreeCleanup === "project"
      ? (entry.settings.worktreeCleanup?.mode ?? "inherit")
      : "inherit";
  const mode = projectMode(target);
  const mixedModes = targets.some((entry) => projectMode(entry) !== mode);
  const updateSettings = useUpdateScopedSettings();
  const clearSettings = useClearScopedSettings();
  const rules = targets.map(({ settings }) => ({
    ...settings.storageCleanup,
    ...resolveWorktreeCleanup(settings, null),
  }));
  const isMixed = (key: keyof StorageCleanupSettings) =>
    rules.some((rule) => rule[key] !== settings[key]);
  const ruleStatus = (key: keyof StorageCleanupSettings) =>
    isMixed(key) ? "Mixed across selected computers" : undefined;
  // A click on a mixed deletion rule turns it off everywhere, whichever computer comes first.
  const cleanupSwitch = (key: "worktreeOnDelete" | "worktreeOnMerge" | "worktreeUnchanged") => ({
    mixed: isMixed(key),
    checked: settings[key] || isMixed(key),
  });
  const retention = (
    key:
      | "worktreeAfterDays"
      | "worktreeSettledAfterDays"
      | "browserArtifactsAfterDays"
      | "logsAfterDays",
  ) => {
    const enabled = settings[key] !== null || rules.some((rule) => rule[key] !== null);
    return {
      enabled,
      mixed: enabled && rules.some((rule) => rule[key] === null),
      value: isMixed(key) ? null : settings[key],
    };
  };
  const update = (patch: Partial<StorageCleanupSettings>) =>
    updateSettings({ storageCleanup: patch });
  const updateWorktree = (patch: Partial<WorktreeCleanupRules>) =>
    isProjectScope
      ? updateSettings({ worktreeCleanup: { mode: "custom", rules: patch } })
      : update(patch);

  if (
    isProjectScope &&
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.projectWorktreeCleanup !== true,
    )
  ) {
    return (
      <SettingsScopeNotice target="all">
        Update the selected computers to configure project worktree cleanup.
      </SettingsScopeNotice>
    );
  }

  if (
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.storageCleanup !== true,
    )
  ) {
    return (
      <SettingsScopeNotice
        target="environment"
        eligibleEnvironmentIds={connectedEnvironments
          .filter(
            (environment) =>
              environment.serverConfig?.environment.capabilities.storageCleanup === true,
          )
          .map((environment) => environment.environmentId)}
      >
        Update SSHCode on the selected computers to use storage cleanup, or choose one that supports
        it.
      </SettingsScopeNotice>
    );
  }

  return (
    <SettingsPageContainer>
      {!isProjectScope && <DataFolderSettings />}
      {!isProjectScope && <SearchIndexSettings />}
      <SettingsSection id="storage-worktrees" title="Worktrees">
        {!isProjectScope && <WorktreesDirectoryRow />}
        {isProjectScope && (
          <SettingsRow
            title="Automatic worktree cleanup"
            description={
              mode === "off"
                ? "Keep this project's worktrees until you delete them manually."
                : mode === "custom"
                  ? "Use these rules for this project."
                  : "Use each computer's worktree cleanup settings."
            }
            serverScoped
            settingKeys={["worktreeCleanup"]}
            mixed={mixedModes}
            control={
              <Select
                value={mixedModes ? null : mode}
                onValueChange={(next) => {
                  if (next === "inherit") clearSettings(["worktreeCleanup"]);
                  else if (next === "off") updateSettings({ worktreeCleanup: { mode: "off" } });
                  else if (next === "custom")
                    updateSettings({ worktreeCleanup: { mode: "custom", rules: {} } });
                }}
              >
                <SelectTrigger size="sm" aria-label="Automatic worktree cleanup">
                  <SelectValue>
                    {mixedModes
                      ? "Mixed"
                      : mode === "inherit"
                        ? "Inherit"
                        : mode === "off"
                          ? "Off"
                          : "Custom"}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="inherit">Inherit</SelectItem>
                  <SelectItem value="off">Off</SelectItem>
                  <SelectItem value="custom">Custom</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        )}
        {(!isProjectScope || (!mixedModes && mode === "custom")) && (
          <>
            <SettingsRow
              title="Delete worktrees with deleted chats"
              status={ruleStatus("worktreeOnDelete")}
              description="Remove unused worktrees when active or archived chats are deleted. The local file rule decides which changes keep a worktree."
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label="Delete worktrees with deleted chats"
                  {...cleanupSwitch("worktreeOnDelete")}
                  onCheckedChange={(worktreeOnDelete) => updateWorktree({ worktreeOnDelete })}
                />
              }
            />
            <SettingsRow
              title="Delete inactive worktrees"
              status={ruleStatus("worktreeAfterDays")}
              description="Remove worktrees after their chats have been inactive for this many days. Branches and chat history are kept."
              serverScoped={!isProjectScope}
              control={
                <RetentionControl
                  label="Delete inactive worktrees"
                  {...retention("worktreeAfterDays")}
                  onChange={(worktreeAfterDays) => updateWorktree({ worktreeAfterDays })}
                />
              }
            />
            {connectedEnvironments.length > 0 &&
              connectedEnvironments.every(
                (environment) =>
                  environment.serverConfig?.environment.capabilities.settledWorktreeCleanup ===
                  true,
              ) && (
                <SettingsRow
                  title="Delete settled worktrees"
                  status={[
                    ruleStatus("worktreeSettledAfterDays"),
                    environments.length > connectedEnvironments.length
                      ? "Offline computers will not get this setting"
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(". ")}
                  description="Remove worktrees this many days after their chat settles. Set 0 days to remove them at the next cleanup. Branches and chat history are kept."
                  serverScoped={!isProjectScope}
                  control={
                    <RetentionControl
                      label="Delete settled worktrees"
                      {...retention("worktreeSettledAfterDays")}
                      minimum={0}
                      onChange={(worktreeSettledAfterDays) =>
                        updateWorktree({ worktreeSettledAfterDays })
                      }
                    />
                  }
                />
              )}
            <SettingsRow
              title="Delete merged worktrees"
              status={ruleStatus("worktreeOnMerge")}
              description="Remove worktrees whose pull request is merged and whose commits are included in the default branch."
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label="Delete merged worktrees"
                  {...cleanupSwitch("worktreeOnMerge")}
                  onCheckedChange={(worktreeOnMerge) => updateWorktree({ worktreeOnMerge })}
                />
              }
            />
            <SettingsRow
              title="Delete unchanged worktrees"
              status={ruleStatus("worktreeUnchanged")}
              description="Remove worktrees with no commits beyond the default branch."
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label="Delete unchanged worktrees"
                  {...cleanupSwitch("worktreeUnchanged")}
                  onCheckedChange={(worktreeUnchanged) => updateWorktree({ worktreeUnchanged })}
                />
              }
            />
            {connectedEnvironments.every(
              (environment) =>
                environment.serverConfig?.environment.capabilities.storageCleanupRun === true,
            ) && (
              <SettingsRow
                {...searchableSetting("storage-worktree-keep-when")}
                status={ruleStatus("worktreeKeepWhen")}
                description={
                  isMixed("worktreeKeepWhen")
                    ? "Some computers can delete ignored files such as .env. Check each computer’s rule."
                    : settings.worktreeKeepWhen === "any-local-files"
                      ? "Includes ignored files, except node_modules."
                      : settings.worktreeKeepWhen === "tracked-changes"
                        ? "Deletes untracked and ignored files unless a kept path is present."
                        : "Keeps edits and untracked files. Deletes ignored files unless a kept path is present."
                }
                serverScoped={!isProjectScope}
                control={
                  <Select
                    value={ruleStatus("worktreeKeepWhen") ? null : settings.worktreeKeepWhen}
                    onValueChange={(next) => {
                      if (
                        next === "any-local-files" ||
                        next === "uncommitted-changes" ||
                        next === "tracked-changes"
                      )
                        updateWorktree({ worktreeKeepWhen: next });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="Keep worktrees with local changes">
                      <SelectValue>
                        {ruleStatus("worktreeKeepWhen")
                          ? "Mixed"
                          : KEEP_WHEN_LABELS[settings.worktreeKeepWhen]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value="any-local-files">Any local files</SelectItem>
                      <SelectItem value="uncommitted-changes">Uncommitted changes</SelectItem>
                      <SelectItem value="tracked-changes">Edited tracked files</SelectItem>
                    </SelectPopup>
                  </Select>
                }
              />
            )}
          </>
        )}
        {!isProjectScope && <KeptWorktreeFilesRow />}
      </SettingsSection>

      {!isProjectScope && (
        <SettingsSection id="storage-artifacts" title="Artifacts and logs">
          <SettingsRow
            title="Delete old browser artifacts"
            status={ruleStatus("browserArtifactsAfterDays")}
            description="Delete saved browser captures after this many days. Older capture links will no longer open."
            serverScoped
            control={
              <RetentionControl
                label="Delete old browser artifacts"
                {...retention("browserArtifactsAfterDays")}
                onChange={(browserArtifactsAfterDays) => update({ browserArtifactsAfterDays })}
              />
            }
          />
          <SettingsRow
            title="Delete old rotated logs"
            status={ruleStatus("logsAfterDays")}
            description="Delete inactive rotated log files after this many days. Current logs are kept."
            serverScoped
            control={
              <RetentionControl
                label="Delete old rotated logs"
                {...retention("logsAfterDays")}
                onChange={(logsAfterDays) => update({ logsAfterDays })}
              />
            }
          />
        </SettingsSection>
      )}
      {!isProjectScope && <CleanupSection />}
    </SettingsPageContainer>
  );
}
