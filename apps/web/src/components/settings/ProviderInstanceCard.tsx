"use client";

import { copyHiddenField } from "~/lib/copyHiddenField";
import { keyNameLabel, keySiteLabel } from "@t3tools/client-runtime/secret-request";
import { isFullPath } from "@t3tools/shared/path";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { useAccountName } from "../../hooks/useAccountName";

import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useNowMinuteMs } from "../../hooks/useNowMinute";

import { Spinner } from "~/components/ui/spinner";

import {
  AlertTriangleIcon,
  CheckIcon,
  ArrowUpCircleIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LayersIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Lock as LockGlyph, LockOpen } from "lucide";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  isModelScopeQwenInstanceId,
  isProviderDriverKind,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type AcpRegistryUrlAuthAction,
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type SharedKeyId,
} from "@t3tools/contracts";

import {
  type CustomModelDefinition,
  readCustomModelEntries,
  toCustomModelSetting,
} from "@t3tools/shared/model";
import { requestConfirmDialog } from "../../confirmDialog";
import { cn } from "../../lib/utils";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { MorphIcon } from "~/components/MorphIcon";
import { DraftInput } from "../ui/draft-input";
import { SecretInput } from "./SecretInput";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type {
  ProviderClientDefinition,
  ProviderEnvironmentField,
} from "@t3tools/provider-core/client";
import { deriveProviderSettingsFields, ProviderSettingsForm } from "./ProviderSettingsForm";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { AcpSessionManagementSection } from "./AcpSessionManagementSection";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import {
  getProviderVersionAdvisoryPresentation,
  PROVIDER_STATUS_STYLES,
  getProviderSummary,
  providerLimitNote,
  providerStatusKey,
  getProviderVersionLabel,
  type ProviderStatusKey,
} from "./providerStatus";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function ProviderStatusDiagnostic({
  detail,
  children,
}: {
  detail: string | null;
  children: ReactElement;
}) {
  if (!detail) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipPopup side="top">{detail}</TooltipPopup>
    </Tooltip>
  );
}

let environmentVariableDraftId = 0;
const nextEnvironmentVariableDraftId = () => `provider-env-${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
  /** The name the server keeps the hidden value under. */
  readonly storedName?: string;
  readonly sharedKey?: SharedKeyId;
};

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
  index: number,
): EnvironmentDraftRow {
  return {
    id: `${index}:${variable.name}`,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
    ...(variable.valueRedacted === true ? { storedName: variable.name } : {}),
    ...(variable.sharedKey !== undefined ? { sharedKey: variable.sharedKey } : {}),
  };
}

/** A row with something in it that cannot be saved under its name; it holds the others back. */
const hasUnusableName = (row: EnvironmentDraftRow): boolean => {
  const name = row.name.trim();
  return (
    !ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name) &&
    (name.length > 0 ||
      row.value.length > 0 ||
      row.sensitive !== true ||
      row.valueRedacted !== undefined)
  );
};

/**
 * A saved secret under a new name or as plain text. The server keeps the value under the old name
 * and never sends it back, so saving this would erase it: the row waits for the value.
 */
const needsValueAgain = (row: EnvironmentDraftRow): boolean =>
  row.valueRedacted === true &&
  row.sharedKey === undefined &&
  (!row.sensitive || row.name.trim() !== row.storedName);

/**
 * The first name two rows share, or that a field of its own holds. The server keeps one value per
 * name, so an empty second one would erase the first one's saved key.
 */
function nameUsedTwice(
  rows: ReadonlyArray<EnvironmentDraftRow>,
  reservedNames: ReadonlySet<string> | undefined,
): string | undefined {
  const seen = new Set(reservedNames);
  for (const row of rows) {
    const name = row.name.trim();
    if (name.length === 0) continue;
    if (seen.has(name)) return name;
    seen.add(name);
  }
  return undefined;
}

/**
 * The rows after the saved variables changed. A row stays the same row, so whoever types in it is
 * not interrupted, and so does a new one that could not be saved yet.
 */
function mergeEnvironmentRows(
  rows: ReadonlyArray<EnvironmentDraftRow>,
  previous: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ReadonlyArray<EnvironmentDraftRow> {
  const left = [...rows];
  const saved = environment.map((variable, index) => {
    const match = left.findIndex(
      (row) => (needsValueAgain(row) ? row.storedName : row.name.trim()) === variable.name,
    );
    const [row] = match === -1 ? [] : left.splice(match, 1);
    if (row && needsValueAgain(row)) return row;
    const id = row?.id ?? nextEnvironmentVariableDraftId();
    return { ...makeEnvironmentDraftRow(variable, index), id };
  });
  // A name that was saved before and is gone was removed elsewhere.
  const removed = new Set(previous.map((variable) => variable.name));
  for (const variable of environment) removed.delete(variable.name);
  const unsaved = left.filter((row) => row.valueRedacted !== true && !removed.has(row.name.trim()));
  return [...saved, ...unsaved];
}

function providerEnvironmentsEqual(
  left: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  right: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): boolean {
  return (
    left.length === right.length &&
    left.every((variable, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        variable.name === other.name &&
        variable.value === other.value &&
        variable.sensitive === other.sensitive &&
        variable.valueRedacted === other.valueRedacted &&
        variable.sharedKey === other.sharedKey
      );
    })
  );
}

/**
 * Read `customModels` from the opaque config blob. The concrete driver
 * schemas type it as `CustomModelSetting[]`, but it arrives here as
 * `Schema.Unknown`, so the shared reader does the shape checking.
 */
function readConfigCustomModels(config: unknown): ReadonlyArray<CustomModelDefinition> {
  if (config === null || typeof config !== "object") return [];
  return readCustomModelEntries((config as Record<string, unknown>).customModels);
}

function readConfigString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Set `key` to an arbitrary value on the opaque config blob. Unlike
 * provider settings field updates, does not drop empty-looking values — the
 * caller is responsible for deciding whether an empty array / empty
 * object should be stored explicitly (e.g. `customModels: []` is a
 * meaningful "user cleared their custom list" state distinct from
 * "driver default").
 */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

/**
 * Custom rows come from current settings so name/descriptor edits show
 * instantly; a bare entry falls back to the live row's driver-default
 * capabilities (the server fills those in on its next probe).
 */
export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
}): ReadonlyArray<ServerProviderModel> {
  const liveCustomModelsBySlug = new Map(
    Arr.filterMap(input.liveModels ?? [], (model) =>
      model.isCustom ? Result.succeed([model.slug, model] as const) : Result.failVoid,
    ),
  );
  const serverModels = input.liveModels?.filter((model) => !model.isCustom) ?? [];
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  // A custom entry with a built-in slug only renames that built-in on the
  // server, so the built-in row already shows it.
  const customModels = input.customModels.flatMap((entry) =>
    serverSlugs.has(entry.slug)
      ? []
      : [
          {
            slug: entry.slug,
            name: entry.name,
            isCustom: true,
            capabilities:
              (entry.capabilities?.optionDescriptors
                ? entry.capabilities
                : liveCustomModelsBySlug.get(entry.slug)?.capabilities) ??
              entry.capabilities ??
              null,
          },
        ],
  );
  return [...serverModels, ...customModels];
}

function ProviderAuthEmail(props: { readonly email: string | undefined }) {
  const email = props.email?.trim();
  if (!email) return null;

  return (
    <RedactedSensitiveText
      value={email}
      ariaLabel="Toggle account email visibility"
      revealTooltip="Click to reveal email"
      hideTooltip="Click to hide email"
      className="max-w-full truncate"
    />
  );
}

export function readProviderEnvironmentVariable(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  name: string,
): ProviderInstanceEnvironmentVariable | undefined {
  return environment?.find((variable) => variable.name === name);
}

export function providerEnvironmentWithoutNames(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  names: ReadonlySet<string>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  return (environment ?? []).filter((variable) => !names.has(variable.name));
}

export function nextProviderEnvironmentWithFieldValue(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  field: ProviderEnvironmentField,
  value: string,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const trimmed = value.trim();
  const next: ProviderInstanceEnvironmentVariable[] = [];
  let found = false;

  for (const variable of environment ?? []) {
    if (variable.name !== field.name) {
      next.push(variable);
      continue;
    }
    found = true;
    if (trimmed.length > 0) {
      next.push({
        name: variable.name,
        value: trimmed,
        sensitive: field.sensitive ?? true,
      });
    }
  }

  if (!found && trimmed.length > 0) {
    next.push({
      name: field.name,
      value: trimmed,
      sensitive: field.sensitive ?? true,
    });
  }

  return next;
}

/** A saved secret can't be shown or brought back, so what erases one asks this first. */
async function confirmLosingValue(
  question: string,
  variable: { readonly valueRedacted?: boolean | undefined } | undefined,
): Promise<boolean> {
  if (variable?.valueRedacted !== true) return true;
  const message = `${question}\nIts saved value can't be shown or brought back.`;
  return (
    (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message)
  );
}

function variableValue(hidden: boolean, value: string) {
  if (!hidden || !value || /^(?:true|false|yes|no|on|off|\d+)$/i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) return keySiteLabel(true, value);
  return privacyLabel(true, isFullPath(value) ? "File" : "Tag", value, value);
}

function ProviderEnvironmentFieldRow(props: {
  readonly field: ProviderEnvironmentField;
  readonly variable: ProviderInstanceEnvironmentVariable | undefined;
  readonly idPrefix: string;
  readonly onCommit: (field: ProviderEnvironmentField, value: string) => void;
  readonly onRemove: (field: ProviderEnvironmentField) => void;
}) {
  const hidden = usePrivacyMode();
  const inputId = `${props.idPrefix}-environment-${props.field.name}`;
  const value = props.variable?.valueRedacted ? "" : (props.variable?.value ?? "");
  const shownValue = variableValue(hidden, value);
  // The provider can change elsewhere while the question is open.
  const removeNow = useStableCallback(() => props.onRemove(props.field));
  const remove = async () => {
    if (await confirmLosingValue(`Remove ${props.field.label}?`, props.variable)) removeNow();
  };

  return (
    <SettingsRow
      title={<label htmlFor={inputId}>{props.field.label}</label>}
      description={props.field.description}
      control={
        <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
          {props.field.sensitive === false ? (
            <DraftInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              autoComplete="off"
              key={hidden ? "hidden" : "visible"}
              readOnly={shownValue !== value}
              onCopy={copyHiddenField(shownValue !== value, value)}
              value={shownValue}
              onCommit={(next) => props.onCommit(props.field, next)}
              placeholder={props.field.placeholder}
              spellCheck={false}
            />
          ) : (
            <SecretInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              value={value}
              onCommit={(next) => props.onCommit(props.field, next)}
              placeholder={props.field.placeholder}
              configured={props.variable?.valueRedacted === true}
              spellCheck={false}
            />
          )}
          {props.variable ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-destructive"
              onClick={() => void remove()}
              aria-label={`Clear ${props.field.label}`}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

/** Picks the shared key a variable links, or back to its own value. */
function SharedKeyPicker(props: {
  readonly entries: ReadonlyArray<readonly [string, ServerSettings["sharedKeys"][SharedKeyId]]>;
  readonly selected: SharedKeyId | undefined;
  readonly label: string;
  readonly onSelect: (sharedKey: SharedKeyId | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const hidden = usePrivacyMode();
  const choose = (sharedKey: SharedKeyId | undefined) => {
    setOpen(false);
    if (sharedKey !== props.selected) props.onSelect(sharedKey);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={`Use a shared key for ${props.label}`}
                />
              }
            />
          }
        >
          <KeyRoundIcon className={cn("size-3", props.selected !== undefined && "text-primary")} />
        </TooltipTrigger>
        <TooltipPopup side="top">Use a shared key</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" padding="none">
        <div role="menu" className="flex min-w-44 flex-col p-1 text-sm">
          {props.entries.map(([id, key]) => (
            <button
              key={id}
              type="button"
              role="menuitemradio"
              aria-checked={props.selected === id}
              className="flex items-center gap-2 rounded px-2 py-1 text-left hover:bg-accent"
              onClick={() => choose(id as SharedKeyId)}
            >
              <CheckIcon
                className={cn("size-3", props.selected === id ? "opacity-100" : "opacity-0")}
              />
              {keyNameLabel(hidden, key.label, id)}
            </button>
          ))}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={props.selected === undefined}
            className="flex items-center gap-2 rounded px-2 py-1 text-left text-muted-foreground hover:bg-accent"
            onClick={() => choose(undefined)}
          >
            <CheckIcon
              className={cn("size-3", props.selected === undefined ? "opacity-100" : "opacity-0")}
            />
            Own value
          </button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ProviderEnvironmentSection(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
  readonly sharedKeys?: ServerSettings["sharedKeys"] | undefined;
  readonly description?: string | undefined;
  /** True while a row can't be used yet, so `onChange` holds its rows back. */
  readonly onUnsavedChange?: ((unsaved: boolean) => void) | undefined;
  /** Names that have a field of their own on the page. */
  readonly reservedNames?: ReadonlySet<string> | undefined;
}) {
  const hidden = usePrivacyMode();
  const sharedKeyEntries = Object.entries(props.sharedKeys ?? {}).toSorted(([, a], [, b]) =>
    a.label.localeCompare(b.label),
  );
  const [rows, setRows] = useState<ReadonlyArray<EnvironmentDraftRow>>(() =>
    props.environment.map(makeEnvironmentDraftRow),
  );
  const previousEnvironmentRef = useRef(props.environment);
  const lastPublishedEnvironmentRef = useRef<
    ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined
  >(undefined);

  useEffect(() => {
    const previousEnvironment = previousEnvironmentRef.current;
    const lastPublishedEnvironment = lastPublishedEnvironmentRef.current;
    previousEnvironmentRef.current = props.environment;
    lastPublishedEnvironmentRef.current = undefined;
    if (
      previousEnvironment === props.environment ||
      providerEnvironmentsEqual(previousEnvironment, props.environment) ||
      (lastPublishedEnvironment !== undefined &&
        providerEnvironmentsEqual(lastPublishedEnvironment, props.environment))
    ) {
      return;
    }
    setRows((current) => mergeEnvironmentRows(current, previousEnvironment, props.environment));
  }, [props.environment]);

  const publishRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const unsaved =
      nextRows.some((row) => hasUnusableName(row) || needsValueAgain(row)) ||
      nameUsedTwice(nextRows, props.reservedNames) !== undefined;
    props.onUnsavedChange?.(unsaved);
    if (unsaved) return;
    const published: ProviderInstanceEnvironmentVariable[] = [];
    for (const row of nextRows) {
      const name = row.name.trim();
      if (name.length === 0) continue;
      const { id: _id, storedName: _storedName, ...rest } = row;
      // A linked variable stores no value of its own; the server fills it.
      published.push(
        rest.sharedKey !== undefined
          ? { name, value: "", sensitive: true, sharedKey: rest.sharedKey }
          : { ...rest, name },
      );
    }
    lastPublishedEnvironmentRef.current = published;
    props.onChange(published);
  };

  // The rows and the provider can change elsewhere while a question is open.
  const changeRows = useStableCallback(
    (change: (rows: ReadonlyArray<EnvironmentDraftRow>) => ReadonlyArray<EnvironmentDraftRow>) => {
      const nextRows = change(rows);
      setRows(nextRows);
      publishRows(nextRows);
    },
  );

  const updateVariable = (id: string, patch: Partial<Omit<EnvironmentDraftRow, "id">>) =>
    changeRows((current) =>
      current.map((row) =>
        row.id === id
          ? {
              ...row,
              ...patch,
              ...(patch.value !== undefined ? { valueRedacted: false } : {}),
            }
          : row,
      ),
    );

  // Linking or unlinking starts the variable without a value of its own.
  const linkVariable = async (linked: EnvironmentDraftRow, sharedKey: SharedKeyId | undefined) => {
    // A linked variable is redacted too, but its value stays with the shared key.
    const ownValue = linked.sharedKey === undefined ? linked : undefined;
    const name = keyNameLabel(hidden, linked.storedName ?? linked.name);
    if (!(await confirmLosingValue(`Use a shared key for ${name}?`, ownValue))) return;
    changeRows((current) =>
      current.map((row): EnvironmentDraftRow => {
        if (row.id !== linked.id) return row;
        const base = { id: row.id, name: row.name, value: "", sensitive: true };
        return sharedKey === undefined ? base : { ...base, sharedKey };
      }),
    );
  };

  const removeVariable = async (removed: EnvironmentDraftRow) => {
    if (
      !(await confirmLosingValue(
        `Remove ${keyNameLabel(hidden, removed.storedName ?? removed.name)}?`,
        removed,
      ))
    )
      return;
    changeRows((current) => current.filter((row) => row.id !== removed.id));
  };

  const addVariable = () =>
    setRows([
      ...rows,
      {
        id: nextEnvironmentVariableDraftId(),
        name: "",
        value: "",
        sensitive: true,
      },
    ]);

  const usedTwice = nameUsedTwice(rows, props.reservedNames);

  return (
    <SettingsRow
      title="Variables"
      description={props.description ?? "API keys, base URLs, and other per-instance CLI settings."}
      control={
        <Button type="button" size="sm" variant="outline" onClick={addVariable}>
          <PlusIcon className="size-3" />
          Add variable
        </Button>
      }
    >
      {rows.length > 0 ? (
        <div className="mt-3 min-w-0 space-y-2 pb-2">
          {rows.map((variable, index) => {
            const name = variable.name ? keyNameLabel(hidden, variable.name) : "";
            const value = variableValue(hidden, variable.valueRedacted ? "" : variable.value);
            const shared = variable.sharedKey && props.sharedKeys?.[variable.sharedKey];
            return (
              <div key={variable.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <DraftInput
                  size="sm"
                  font="mono"
                  className="w-full min-w-0 sm:w-44 sm:shrink-0"
                  key={hidden ? "hidden" : "visible"}
                  readOnly={name !== variable.name}
                  onCopy={copyHiddenField(name !== variable.name, variable.name)}
                  value={name}
                  onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                  placeholder="VARIABLE_NAME"
                  spellCheck={false}
                  aria-label={`Environment variable name ${index + 1}`}
                />
                <span className="hidden text-xs text-muted-foreground sm:inline" aria-hidden>
                  =
                </span>
                {variable.sharedKey !== undefined ? (
                  <span
                    className={cn(
                      "inline-flex h-7 min-w-0 flex-1 items-center gap-1.5 truncate rounded-md border border-dashed px-2 text-xs",
                      props.sharedKeys?.[variable.sharedKey]
                        ? "text-muted-foreground"
                        : "border-destructive/50 text-destructive",
                    )}
                  >
                    <KeyRoundIcon className="size-3 shrink-0" aria-hidden />
                    {shared
                      ? `Shared: ${keyNameLabel(hidden, shared.label, variable.sharedKey)}`
                      : "Shared key was removed"}
                  </span>
                ) : variable.sensitive ? (
                  <SecretInput
                    size="sm"
                    font="mono"
                    className="min-w-0 flex-1"
                    value={variable.valueRedacted ? "" : variable.value}
                    onCommit={(value) => updateVariable(variable.id, { value })}
                    placeholder="value"
                    configured={variable.valueRedacted === true && !needsValueAgain(variable)}
                    spellCheck={false}
                    aria-label={`Environment variable value ${index + 1}`}
                  />
                ) : (
                  <DraftInput
                    size="sm"
                    font="mono"
                    className="min-w-0 flex-1"
                    key={hidden ? "private-value" : "public-value"}
                    readOnly={!!value && value !== variable.value}
                    onCopy={copyHiddenField(!!value && value !== variable.value, variable.value)}
                    value={value}
                    onCommit={(value) => updateVariable(variable.id, { value })}
                    autoComplete="off"
                    placeholder="value"
                    spellCheck={false}
                    aria-label={`Environment variable value ${index + 1}`}
                  />
                )}
                {sharedKeyEntries.length > 0 || variable.sharedKey !== undefined ? (
                  <SharedKeyPicker
                    entries={sharedKeyEntries}
                    selected={variable.sharedKey}
                    label={name || String(index + 1)}
                    onSelect={(sharedKey) => void linkVariable(variable, sharedKey)}
                  />
                ) : null}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="ghost-muted"
                        disabled={variable.sharedKey !== undefined}
                        onClick={() =>
                          updateVariable(variable.id, { sensitive: !variable.sensitive })
                        }
                        aria-pressed={variable.sensitive}
                        aria-label={`Mark environment variable ${name || index + 1} as sensitive`}
                      >
                        <MorphIcon
                          className="size-3"
                          icon={variable.sensitive ? LockGlyph : LockOpen}
                        />
                      </Button>
                    }
                  />
                  <TooltipPopup side="top">
                    {variable.sensitive ? "Sensitive, stored separately" : "Plain text"}
                  </TooltipPopup>
                </Tooltip>
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-destructive"
                  onClick={() => void removeVariable(variable)}
                  aria-label={`Remove environment variable ${name || index + 1}`}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            );
          })}
          {rows.some(hasUnusableName) ? (
            <p role="alert" className="text-xs text-destructive">
              Not saved yet. A name needs letters, digits or _ and can't start with a digit.
            </p>
          ) : null}
          {usedTwice !== undefined ? (
            <p role="alert" className="text-xs text-destructive">
              Not saved yet. {keyNameLabel(hidden, usedTwice)} is already in use, so change that one
              or use another name.
            </p>
          ) : null}
          {rows.some(needsValueAgain) ? (
            <p role="alert" className="text-xs text-destructive">
              Not saved yet. A saved value can't be shown or moved to another name, so type it
              again, or change this back.
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            Sensitive values are stored separately and never returned to the app.
          </p>
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** Nothing brings back a deleted provider's settings and saved keys, so it asks first. */
export function DeleteProviderInstanceButton(props: {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly disabled: boolean;
  readonly onDelete: () => void;
}) {
  const confirmDelete = async () => {
    const message = `Delete ${props.name}?\nIts settings and saved keys are removed. Chats that used it are kept.`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) props.onDelete();
  };
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost-destructive"
      disabled={props.disabled}
      onClick={() => void confirmDelete()}
      aria-label={`Delete instance ${props.instanceId}`}
    >
      <Trash2Icon />
    </Button>
  );
}

/**
 * When a project is in scope, the enable control reads and writes that
 * project's override instead of the environment's `instance.enabled`.
 * `value` is the project's explicit override (`undefined` means it
 * inherits the environment); `effectiveEnabled` is what the Switch shows.
 */
/**
 * The project-scope counterpart of a settings row's inheritance indicator:
 * hover for the summary, open for the project and device values side by side.
 */
function ProjectOverrideInheritance({
  projectEnabled,
  deviceEnabled,
}: {
  readonly projectEnabled: boolean;
  readonly deviceEnabled: boolean;
}) {
  const layers = [
    { key: "project", label: "Project", enabled: projectEnabled, effective: true },
    { key: "device", label: "Computer", enabled: deviceEnabled, effective: false },
  ];
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label="Overridden for this project. Show where this value comes from"
                />
              }
            />
          }
        >
          <LayersIcon className="size-3 text-primary" />
        </TooltipTrigger>
        <TooltipPopup side="top">Overridden for this project</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" width="md" padding="none">
        <ol role="list" className="px-3 py-2.5 text-sm">
          {layers.map((layer) => (
            <li
              key={layer.key}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                layer.effective && "bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.label}
              </span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  layer.effective ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.enabled ? "On" : "Off"}
                {layer.effective ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                ) : (
                  <span aria-hidden className="size-3.5 shrink-0" />
                )}
              </span>
            </li>
          ))}
        </ol>
      </PopoverPopup>
    </Popover>
  );
}

interface ProjectOverrideControl {
  readonly value: boolean | undefined;
  readonly effectiveEnabled: boolean;
  readonly onChange: (next: boolean) => void;
  readonly onReset: () => void;
}

// A deep link or a new account can select a row outside the list's viewport.
// Only scroll the list, leaving the settings page and its search target alone.
function revealProvider(row: HTMLDivElement | null) {
  const list = row?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!row || !list) return;
  const viewport = list.getBoundingClientRect();
  const account = row.getBoundingClientRect();
  const above = account.top - viewport.top;
  const below = account.bottom - viewport.bottom;
  if (above >= 0 && below <= 0) return;
  // A click can choose an account cut off at an edge. Moving it only until it is whole keeps it
  // under the pointer; further, and a second click would choose another account.
  const inSight = account.bottom > viewport.top && account.top < viewport.bottom;
  if (inSight) list.scrollTop += above < 0 ? above : Math.min(below, above);
  else list.scrollTop += above - Math.max(0, (viewport.height - account.height) / 2);
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: ProviderClientDefinition | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly mode: "list" | "editor";
  readonly selected?: boolean | undefined;
  readonly onSelect?: (() => void) | undefined;
  readonly readOnly?: boolean | undefined;
  readonly canWriteSettings?: boolean;
  readonly onUpdate: (
    nextInstance: ProviderInstanceConfig,
  ) => void | boolean | Promise<void | boolean>;
  /**
   * Pass `undefined` to hide the delete footer entirely. Built-in default
   * instance slots use `undefined` — they can't be deleted without losing
   * the slot, and their "reset to defaults" affordance lives on an outer
   * reset button instead. Explicit `| undefined` in the type accommodates
   * `exactOptionalPropertyTypes: true`, where an absent key and
   * `{ onDelete: undefined }` are treated as distinct shapes.
   */
  readonly onDelete?: (() => void) | undefined;
  /**
   * Optional outer reset button rendered next to the driver icon. Built-in
   * default slots supply a reset-to-factory control here; custom instances
   * omit it.
   */
  readonly headerAction?: ReactNode | undefined;
  /** This agent's last update with its Undo, shown under the editor's header. */
  readonly updateNote?: ReactNode | undefined;
  readonly setup?: ReactNode;
  readonly runtime?: ReactNode;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels?: ReadonlyArray<string>,
  ) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  readonly onRunUpdate?: (() => void) | undefined;
  readonly onInstallRecommended?: (() => void) | undefined;
  readonly isUpdating?: boolean | undefined;
  readonly onAcceptUrlAuth?: ((action: AcpRegistryUrlAuthAction) => void) | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  /** Keys a variable can link instead of holding its own value. */
  readonly sharedKeys?: ServerSettings["sharedKeys"] | undefined;
  /** Omit this prop entirely for environment-wide editing. */
  readonly projectOverride?: ProjectOverrideControl | undefined;
  readonly acpProjects?:
    | ReadonlyArray<{
        readonly id: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
      }>
    | undefined;
}

const EMPTY_ACP_PROJECTS: NonNullable<ProviderInstanceCardProps["acpProjects"]> = [];

function FailedUpdateOutput({ output }: { readonly output: string }) {
  if (usePrivacyMode()) return null;
  return (
    <pre className="max-h-32 min-w-0 overflow-auto whitespace-pre-wrap text-2xs [overflow-wrap:anywhere]">
      {sanitizeDiagnosticText(output)}
    </pre>
  );
}

/**
 * Renders one provider instance as either a compact selectable list row or
 * the full editor shown beside that list. Both modes use the same enabled
 * state and provider metadata.
 *
 * Behavior notes:
 *   - `liveProvider` is matched by the caller via `instanceId`; when no
 *     match is available (e.g. the server hasn't checked it yet, or the
 *     driver is not shipped by the current build) the card still renders
 *     with a neutral "checking" summary.
 *   - Unknown drivers (`driverOption === undefined`) get a read-only
 *     notice instead of editable fields, so fork instances round-trip
 *     without accidentally destroying their config.
 *   - The enabled Switch writes to the envelope's `instance.enabled`
 *     field, which is the single enabled flag: the server folds any legacy
 *     driver-specific `config.enabled` into the envelope on load and both
 *     sides resolve through `resolveProviderInstanceEnabled` (an explicit
 *     false wins, then envelope, then config, then the driver default).
 *     With `projectOverride` set, the Switch instead reads and writes
 *     that project's override, leaving the environment's `instance.enabled`
 *     untouched.
 */
export function ProviderInstanceCard({
  instanceId,
  instance,
  sharedKeys,
  driverOption,
  liveProvider,
  mode,
  selected = false,
  onSelect,
  readOnly = false,
  canWriteSettings = true,
  onUpdate,
  onDelete,
  headerAction,
  updateNote,
  setup,
  runtime,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
  onRunUpdate,
  onInstallRecommended,
  isUpdating = false,
  onAcceptUrlAuth,
  environmentId,
  acpProjects = EMPTY_ACP_PROJECTS,
  projectOverride,
}: ProviderInstanceCardProps) {
  const enabled = projectOverride?.effectiveEnabled ?? resolveProviderInstanceEnabled(instance);
  const compatibility = enabled ? liveProvider?.compatibilityAdvisory : undefined;
  const isUnconfiguredModelScope =
    enabled && isModelScopeQwenInstanceId(instanceId) && liveProvider === undefined;
  // A locally disabled provider reads "Disabled" with a muted dot even if its
  // last server status is stale. Enabled providers use the server status.
  const statusKey: ProviderStatusKey = !enabled
    ? "disabled"
    : isUnconfiguredModelScope
      ? "warning"
      : providerStatusKey(liveProvider);
  const statusStyle = PROVIDER_STATUS_STYLES[statusKey];
  // `liveProvider.enabled` is machine-wide; a project override can turn it on.
  const nowMs = useNowMinuteMs();
  const summary = !enabled
    ? { headline: "Disabled", detail: null }
    : isUnconfiguredModelScope
      ? {
          headline: "Not set up",
          detail:
            "Under Provider credentials, choose Manage sign-ins and enter the ModelScope token.",
        }
      : getProviderSummary(liveProvider && { ...liveProvider, enabled: true }, nowMs);
  // Signed in and still no use until the reset: the list has to tell such an account apart.
  const limitNote =
    enabled && statusKey === "ready" ? providerLimitNote(liveProvider, nowMs) : null;
  const hideNames = usePrivacyMode();
  const accountName = useAccountName();
  const authEmail = liveProvider?.auth.email?.trim();
  const isAuthenticated = enabled && liveProvider?.auth.status === "authenticated";
  const authLabel =
    enabled && liveProvider?.auth.status === "authenticated"
      ? (liveProvider.auth.label ?? liveProvider.auth.type ?? null)
      : null;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const versionAdvisory = getProviderVersionAdvisoryPresentation(
    liveProvider?.versionAdvisory,
    liveProvider?.compatibilityAdvisory,
    enabled,
  );
  const updateCommand = versionAdvisory?.updateCommand ?? null;
  const updateState = liveProvider?.updateState;
  // The server reports each update step. `isUpdating` also covers the moment
  // between the click and the server's first report.
  const updateProgress = isUpdating
    ? ((updateState?.status === "queued" || updateState?.status === "running"
        ? updateState.message
        : null) ?? "Starting update")
    : null;
  const updateProblem =
    !isUpdating && (updateState?.status === "failed" || updateState?.status === "unchanged")
      ? updateState.message
      : null;
  const failedUpdate = !isUpdating && updateState?.status === "failed" ? updateState : null;
  const hasCompatibilityWarning =
    compatibility !== undefined &&
    compatibility.status !== "supported" &&
    compatibility.status !== "unknown";
  const VersionAdvisoryIcon = hasCompatibilityWarning ? AlertTriangleIcon : ArrowUpCircleIcon;
  const onRunVersionAction = readOnly
    ? undefined
    : versionAdvisory?.targetVersion
      ? onInstallRecommended
      : onRunUpdate;
  const urlAuthAction = liveProvider?.auth.action;
  const displayName = instance.displayName?.trim()
    ? accountName(instanceId, instance.displayName.trim(), instance.driver)
    : driverOption?.label || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const { copyToClipboard } = useCopyToClipboard<{ providerName: string }>({
    onCopy: ({ providerName }) => {
      toastManager.add({
        type: "success",
        title: `${providerName} update command copied`,
        description: "Run it in a terminal when you are ready to update.",
      });
    },
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `Could not copy ${providerName} update command`,
          description: error.message,
        }),
      );
    },
  });

  // Narrow `instance.driver` for callers that key on the closed
  // `ProviderDriverKind` union (e.g. `normalizeModelSlug`'s alias table). Custom
  // fork drivers pass through as `null` and those callers fall back to
  // verbatim behaviour.
  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;
  const customModels =
    instance.driver === "antigravity" ? [] : readConfigCustomModels(instance.config);
  // Server-returned models may lag behind settings writes. Treat server
  // models as the source for built-ins only; custom rows come directly
  // from the current instance config so add/remove reflects immediately.
  const modelsForDisplay = deriveProviderModelsForDisplay({
    liveModels: liveProvider?.models,
    customModels,
  });
  const updateDisplayName = (value: string) => {
    const trimmed = value.trim();
    const { displayName: _omit, ...rest } = instance;
    onUpdate(
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateTrainsOnContent = (value: boolean) => {
    const { trainsOnContent: _omit, ...rest } = instance;
    onUpdate(
      value
        ? ({ ...rest, trainsOnContent: true } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnabled = (value: boolean) => {
    if (projectOverride) {
      projectOverride.onChange(value);
      return;
    }
    onUpdate({ ...instance, enabled: value });
  };

  const updateAccentColor = (value: string) => {
    const normalized = normalizeProviderAccentColor(value);
    const { accentColor: _omit, ...rest } = instance;
    return onUpdate(
      normalized
        ? ({ ...rest, accentColor: normalized } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateConfig = (nextConfig: Record<string, unknown> | undefined) => {
    const { config: _omit, ...rest } = instance;
    return onUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateCustomModels = (next: ReadonlyArray<CustomModelDefinition>) => {
    const nextConfig = nextConfigBlobWithValue(
      instance.config,
      "customModels",
      next.map(toCustomModelSetting),
    );
    const { config: _omit, ...rest } = instance;
    return onUpdate({ ...rest, config: nextConfig } as ProviderInstanceConfig);
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => {
    const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
    const { environment: _omit, ...rest } = instance;
    onUpdate(
      cleaned.length > 0
        ? ({ ...rest, environment: cleaned } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };
  // Drivers that need a named secret (Cursor's API key) get a dedicated field;
  // the generic editor only shows the remaining variables.
  const environmentFields = driverOption?.environmentFields ?? [];
  const environmentFieldNames = new Set(environmentFields.map((field) => field.name));
  const genericEnvironment = providerEnvironmentWithoutNames(
    instance.environment,
    environmentFieldNames,
  );
  const updateGenericEnvironment = (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => {
    const dedicatedEnvironment = (instance.environment ?? []).filter((variable) =>
      environmentFieldNames.has(variable.name),
    );
    updateEnvironment([...dedicatedEnvironment, ...environment]);
  };
  const updateEnvironmentField = (field: ProviderEnvironmentField, value: string) => {
    updateEnvironment(nextProviderEnvironmentWithFieldValue(instance.environment, field, value));
  };
  const removeEnvironmentField = (field: ProviderEnvironmentField) => {
    updateEnvironment(providerEnvironmentWithoutNames(instance.environment, new Set([field.name])));
  };

  const titleIconNode = (
    <ProviderInstanceIcon
      driverKind={driverKind ?? instance.driver}
      displayName={displayName}
      accentColor={accentColor}
      acpRegistryAgentId={
        readConfigString(instance.config, "source") === "local"
          ? undefined
          : (readConfigString(instance.config, "agentId") ?? undefined)
      }
      acpRegistryIconUrl={
        readConfigString(instance.config, "source") === "local"
          ? undefined
          : (readConfigString(instance.config, "registryIconUrl") ?? undefined)
      }
      showBadge={Boolean(accentColor)}
      className="size-5"
      iconClassName="size-4 text-foreground/80"
    />
  );

  const titleTailNode = headerAction ? (
    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">{headerAction}</span>
  ) : null;

  const versionCodeNode = versionLabel ? (
    <code className="text-xs text-muted-foreground">{versionLabel}</code>
  ) : null;

  // Healthy and disabled rows read fine from their text; only trouble gets a dot.
  const statusDotNode =
    statusKey === "warning" || statusKey === "error" || limitNote ? (
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          limitNote ? PROVIDER_STATUS_STYLES.warning.dot : statusStyle.dot,
        )}
        aria-hidden
      />
    ) : null;
  const needsAttention = statusKey === "warning" || statusKey === "error";
  const statusDiagnostic = hasCompatibilityWarning && needsAttention ? summary.detail : null;
  // Keep compatibility copy compact; the version popover carries the explanation.
  const inlineStatusDetail = hasCompatibilityWarning
    ? compatibility?.status === "broken"
      ? "Incompatible"
      : compatibility?.status === "unsupported"
        ? "Unsupported"
        : "Limited support"
    : summary.detail;
  // The editor names the state in a header badge. Under the display name stay
  // only the signed-in account and any detail worth reading.
  const showsAccount = isAuthenticated && Boolean(authEmail) && !needsAttention;
  const statusBadge = (
    <ProviderStatusDiagnostic detail={statusDiagnostic}>
      <Badge
        variant={limitNote?.wholeAccount ? "warning" : statusStyle.badge}
        size="sm"
        tabIndex={statusDiagnostic ? 0 : undefined}
        className="shrink-0"
      >
        {limitNote?.wholeAccount ? "Limit reached" : showsAccount ? "Signed in" : summary.headline}
      </Badge>
    </ProviderStatusDiagnostic>
  );
  const editorStatusNode =
    isAuthenticated && authEmail ? (
      <>
        <ProviderAuthEmail
          key={hideNames ? "hidden" : "visible"}
          email={accountName(instanceId, authEmail)}
        />
        {/* These wrap under a long address, so each reads as its own line without a leading dot. */}
        {authLabel && !hideNames ? <span>{authLabel}</span> : null}
        {limitNote ? <span>{limitNote.text}</span> : null}
        {inlineStatusDetail ? (
          <span className="min-w-0 [overflow-wrap:anywhere]">{inlineStatusDetail}</span>
        ) : null}
      </>
    ) : inlineStatusDetail || limitNote ? (
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {[limitNote?.text, inlineStatusDetail].filter(Boolean).join(" · ")}
      </span>
    ) : null;
  const versionAdvisoryNode = versionAdvisory ? (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size={mode === "list" ? "icon-micro" : "icon-xs"}
                  variant="ghost-muted"
                  className={mode === "list" ? "pointer-events-auto relative shrink-0" : undefined}
                  aria-label={`${updateProgress ? "Updating" : versionAdvisory.title} — view details`}
                >
                  {updateProgress ? (
                    <Spinner tone="muted" {...(mode === "list" ? { size: "sm" as const } : {})} />
                  ) : (
                    <VersionAdvisoryIcon
                      className={cn(
                        mode === "list" && "size-3.5",
                        hasCompatibilityWarning && "text-warning",
                      )}
                    />
                  )}
                </Button>
              }
            />
          }
        />
        <TooltipPopup side="top">
          {updateProgress ? "Updating" : versionAdvisory.title}
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup side="bottom" align="end" width="md" aria-label={versionAdvisory.title}>
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-0.5">
            <p className="text-sm font-semibold leading-tight text-foreground">
              {versionAdvisory.title}
            </p>
            <p
              className={cn(
                "text-xs leading-snug",
                versionAdvisory.emphasis === "strong"
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
              )}
            >
              {versionAdvisory.detail}
            </p>
          </div>
          {onRunVersionAction ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="w-full"
              disabled={isUpdating}
              onClick={onRunVersionAction}
            >
              {isUpdating ? <Spinner /> : <DownloadIcon />}
              {isUpdating
                ? "Updating"
                : versionAdvisory.targetVersion
                  ? `Install ${getProviderVersionLabel(versionAdvisory.targetVersion)}`
                  : "Update now"}
            </Button>
          ) : null}
          {updateProgress || updateProblem ? (
            <p
              aria-live="polite"
              className={cn(
                "text-xs leading-snug [overflow-wrap:anywhere]",
                updateProblem ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {updateProgress ?? updateProblem}
            </p>
          ) : null}
          {onRunVersionAction && updateCommand ? (
            <div className="flex items-center gap-2 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
              <span aria-hidden className="h-px flex-1 bg-border" />
              or, update manually using
              <span aria-hidden className="h-px flex-1 bg-border" />
            </div>
          ) : null}
          {updateCommand ? (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
              <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">
                {updateCommand}
              </code>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      className="shrink-0"
                      onClick={() => copyToClipboard(updateCommand, { providerName: displayName })}
                      aria-label="Copy update command"
                    >
                      <CopyIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipPopup side="top">Copy command</TooltipPopup>
              </Tooltip>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  ) : null;

  if (mode === "list") {
    const diagnostic = needsAttention && !updateProgress ? summary.detail : null;
    return (
      <div
        ref={selected ? revealProvider : undefined}
        data-slot="settings-row"
        className={cn(
          "group relative flex min-h-12 min-w-0 items-center gap-2 px-3 py-1.5 transition-colors",
          selected
            ? "bg-sidebar-row-selected before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:bg-foreground"
            : "hover:bg-sidebar-row-hover",
        )}
      >
        <div
          className={cn(
            "pointer-events-none relative flex min-w-0 flex-1 items-center gap-2 rounded-md text-left transition-opacity",
            !enabled && !selected && "opacity-60 group-hover:opacity-100",
          )}
        >
          {/* Switched off rather than left out: a wrapper that comes and goes with the state
              would rebuild the button and take the keyboard off it. */}
          <Tooltip disabled={!diagnostic}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="pointer-events-auto absolute -inset-1 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={onSelect}
                  aria-label={`Select ${displayName}`}
                  aria-pressed={selected}
                />
              }
            />
            <TooltipPopup side="top">{diagnostic}</TooltipPopup>
          </Tooltip>
          {titleIconNode}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              {/* The version lives in the detail header: in this narrow column it pushed
                  names off ("Qwen4 · Cla…"). An available update still shows here. */}
              <span className="text-sm font-medium leading-tight wrap-anywhere text-foreground">
                {displayName}
              </span>
              {versionAdvisoryNode}
            </span>
            <span className="mt-0.5 flex items-start gap-1.5 text-xs leading-tight text-muted-foreground">
              {/* The dot describes provider health, not the update in progress. */}
              {statusDotNode && !updateProgress ? (
                <span className="flex h-[1.45em] shrink-0 items-center">{statusDotNode}</span>
              ) : null}
              <span aria-live="polite" className="line-clamp-2 min-w-0 wrap-anywhere">
                {updateProgress ? (
                  `Updating · ${updateProgress}`
                ) : (
                  <>
                    {limitNote?.text ?? ("plan" in summary ? summary.plan : summary.headline)}
                    {/* Keep failure reasons in the list. Setup instructions live in the editor. */}
                    {needsAttention && !isUnconfiguredModelScope && inlineStatusDetail
                      ? ` · ${inlineStatusDetail}`
                      : null}
                  </>
                )}
              </span>
            </span>
          </span>
        </div>
        <span className="flex h-5 shrink-0 items-center gap-1">
          {projectOverride?.value !== undefined ? (
            <span className="flex items-center">
              <ProjectOverrideInheritance
                projectEnabled={projectOverride.value}
                deviceEnabled={resolveProviderInstanceEnabled(instance)}
              />
              <SettingResetButton
                label={`${displayName} enablement`}
                tooltip="Reset to the computer's setting"
                disabled={readOnly || !canWriteSettings}
                onClick={projectOverride.onReset}
              />
            </span>
          ) : null}
          <Switch
            checked={enabled}
            disabled={readOnly || (projectOverride !== undefined && !canWriteSettings)}
            onCheckedChange={(checked) => updateEnabled(Boolean(checked))}
            aria-label={`Enable ${displayName}`}
          />
        </span>
      </div>
    );
  }

  const editorHeaderAction = (
    <div className="flex shrink-0 items-center gap-1.5">
      {statusBadge}
      {driverOption?.badgeLabel ? (
        <Badge variant="warning" size="sm" className="shrink-0">
          {driverOption.badgeLabel}
        </Badge>
      ) : null}
      {versionCodeNode}
      {versionAdvisoryNode}
      <span
        inert={readOnly}
        aria-disabled={readOnly || undefined}
        className={cn("inline-flex items-center gap-1", readOnly && "opacity-50")}
      >
        {titleTailNode}
        {onDelete ? (
          <DeleteProviderInstanceButton
            instanceId={instanceId}
            name={displayName}
            disabled={readOnly}
            onDelete={onDelete}
          />
        ) : null}
      </span>
    </div>
  );

  const runtimeFields = driverOption ? (
    <ProviderSettingsForm
      definition={driverOption}
      value={instance.config}
      idPrefix={`provider-instance-${environmentId ?? ""}:${instanceId}`}
      variant="settings"
      onChange={updateConfig}
    />
  ) : (
    <SettingsRow
      title="Driver"
      description={
        <span>
          This instance uses <code className="text-foreground">{String(instance.driver)}</code>,
          which is not available in this build. Its configuration is preserved.
        </span>
      }
    />
  );

  return (
    <>
      <SettingsSection
        variant="plain"
        title={displayName}
        icon={titleIconNode}
        headerAction={editorHeaderAction}
      >
        {updateNote}
        <SettingsRow
          title="Display name"
          status={
            editorStatusNode || failedUpdate || (urlAuthAction && onAcceptUrlAuth) ? (
              <>
                {editorStatusNode ? (
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                    {editorStatusNode}
                  </div>
                ) : null}
                {failedUpdate ? (
                  <div className="grid min-w-0 gap-1 pt-1">
                    <p className="text-warning-foreground [overflow-wrap:anywhere]">
                      {failedUpdate.message ?? "Update failed."}
                    </p>
                    {!readOnly && canWriteSettings && failedUpdate.output?.trim() ? (
                      <FailedUpdateOutput output={failedUpdate.output} />
                    ) : null}
                  </div>
                ) : null}
                {urlAuthAction && onAcceptUrlAuth ? (
                  <div className="grid max-w-xl gap-1.5 pt-1 text-xs">
                    <p>{urlAuthAction.message}</p>
                    <code className="break-all text-2xs">{urlAuthAction.url}</code>
                    <Button
                      render={
                        <a
                          href={urlAuthAction.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => onAcceptUrlAuth(urlAuthAction)}
                        />
                      }
                      size="xs"
                      variant="outline"
                      className="w-fit"
                      disabled={readOnly}
                    >
                      <ExternalLinkIcon />
                      Continue authentication
                    </Button>
                  </div>
                ) : null}
              </>
            ) : undefined
          }
          control={
            <div
              inert={readOnly}
              aria-disabled={readOnly || undefined}
              className={cn(
                "mt-1.5 flex w-full min-w-0 items-center justify-end gap-2 @min-[32rem]/settings-row:mt-0 @min-[32rem]/settings-row:w-auto",
                readOnly && "opacity-50 select-none",
              )}
            >
              <ProviderAccentColorPicker
                layout="inline"
                displayName={displayName}
                value={accentColor}
                onCommit={updateAccentColor}
                commitDelayMs={120}
              />
              <DraftInput
                id={`provider-instance-${instanceId}-display-name`}
                size="sm"
                className="min-w-0 flex-1 @min-[32rem]/settings-row:w-56"
                key={hideNames ? "private" : "public"}
                readOnly={hideNames && !!instance.displayName}
                onCopy={copyHiddenField(
                  hideNames && !!instance.displayName,
                  instance.displayName ?? "",
                )}
                value={
                  hideNames && instance.displayName ? displayName : (instance.displayName ?? "")
                }
                onCommit={updateDisplayName}
                placeholder={driverOption?.label ?? "Instance label"}
                spellCheck={false}
              />
            </div>
          }
        />
        <SettingsRow
          compactControl
          title="Uses my chats for training"
          description="For a plan that uses your chats to improve its models and has no switch against it. Agents are told before they give it a subagent's work."
          control={
            <Switch
              checked={instance.trainsOnContent === true}
              onCheckedChange={(value) => updateTrainsOnContent(Boolean(value))}
              disabled={readOnly}
              aria-label={`${displayName} uses my chats for training`}
            />
          }
        />
      </SettingsSection>

      {setup || environmentFields.length > 0 ? (
        <SettingsSection variant="plain" title="Setup">
          {setup}
          {environmentFields.length > 0 ? (
            <div
              inert={readOnly}
              aria-disabled={readOnly || undefined}
              className={readOnly ? "opacity-50 select-none" : undefined}
            >
              {environmentFields.map((field) => (
                <ProviderEnvironmentFieldRow
                  key={field.name}
                  field={field}
                  variable={readProviderEnvironmentVariable(instance.environment, field.name)}
                  idPrefix={`provider-instance-${instanceId}`}
                  onCommit={updateEnvironmentField}
                  onRemove={removeEnvironmentField}
                />
              ))}
            </div>
          ) : null}
        </SettingsSection>
      ) : null}

      {instance.driver === "codex" && readCodexSetupMode(instance.config) === "managed" ? (
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          <FoldedSettingsSection
            key={instanceId}
            id={`provider-instance-${instanceId}-runtime`}
            title="Runtime"
            headerPlacement="outside"
          >
            {runtime ?? runtimeFields}
          </FoldedSettingsSection>
        </div>
      ) : !driverOption || deriveProviderSettingsFields(driverOption).length > 0 ? (
        <SettingsSection
          variant="plain"
          title="Runtime"
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          {runtimeFields}
        </SettingsSection>
      ) : null}

      <SettingsSection
        variant="plain"
        title="Environment"
        inert={readOnly}
        aria-disabled={readOnly || undefined}
        className={readOnly ? "opacity-50 select-none" : undefined}
      >
        <ProviderEnvironmentSection
          environment={genericEnvironment}
          onChange={updateGenericEnvironment}
          reservedNames={environmentFieldNames}
          sharedKeys={sharedKeys}
          description={
            isModelScopeQwenInstanceId(instanceId)
              ? "API keys, base URLs, and other per-instance CLI settings. QWEN_HOME is managed automatically under the app state directory and ignored if set here."
              : undefined
          }
        />
      </SettingsSection>
      {environmentId !== undefined && liveProvider?.driver === "acpRegistry" ? (
        <AcpSessionManagementSection
          environmentId={environmentId}
          instanceId={instanceId}
          provider={liveProvider}
          projects={acpProjects}
          readOnly={readOnly}
        />
      ) : null}

      {driverOption !== undefined ? (
        <SettingsSection variant="plain" title="Models">
          <div className="px-3 py-3 sm:px-4">
            <p className="mb-3 text-xs text-muted-foreground">
              Model preferences and custom models are saved on the selected computer and shared
              across connected devices.
            </p>
            <ProviderModelsSection
              draftKey={`${environmentId ?? ""}:${instanceId}`}
              canManageCustomModels={!readOnly}
              canWritePreferences={canWriteSettings}
              instanceId={instanceId}
              driverKind={driverKind}
              models={modelsForDisplay}
              customModels={customModels}
              hiddenModels={hiddenModels}
              favoriteModels={favoriteModels}
              modelOrder={modelOrder}
              onChange={updateCustomModels}
              onHiddenModelsChange={onHiddenModelsChange}
              onFavoriteModelsChange={onFavoriteModelsChange}
              onToggleFavorite={onToggleFavorite}
              onModelOrderChange={onModelOrderChange}
            />
          </div>
        </SettingsSection>
      ) : null}
    </>
  );
}
