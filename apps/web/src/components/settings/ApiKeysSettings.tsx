import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { ApiKeyConnection, ApiKeyMetadata, EnvironmentId } from "@t3tools/contracts";
import {
  apiKeySaveError,
  apiKeySaveInput,
  apiKeyDescription,
  apiKeyConnectionLabel,
  connectionNames,
  keyNameLabel,
  projectKeyRows,
  projectPickerSource,
  mergeKeyUsage,
  apiKeyRecipient,
  keyOfOneComputer,
  connectDetails,
  proposalChatNote,
  proposalLine,
} from "@t3tools/client-runtime/secret-request";
import { Trash2Icon } from "lucide-react";
import * as Redacted from "effect/Redacted";
import { useRef, useId, useContext, useMemo, useState, type KeyboardEvent } from "react";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";

import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { requestConfirmDialog } from "../../confirmDialog";
import { serverEnvironment } from "../../state/server";
import { useOwnerActionsRefusal } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApiKeyExpiryPicker } from "../chat/ApiKeyExpiryPicker";
import { ConnectDetails } from "../chat/ConnectDetails";
import { Button } from "../ui/button";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { usePrivacyLabel, usePrivacyMode, usePrivateComputers } from "../../hooks/usePrivacyMode";
import { DefaultKeys, ProjectActivity } from "./DefaultKeys";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogHeader,
  DialogFooter,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SecretInput } from "./SecretInput";
import { ListState } from "../ui/list-state";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/** What removing access does, without promising to recall a copy a tool already has. */
export const apiKeyRemovalNote = (item: Pick<ApiKeyMetadata, "connections">) =>
  `${item.connections?.length ? "Disconnect or Delete stops" : "Delete stops"} SSHCode from sharing this key. A tool that already received it can keep using it until you revoke the key with its provider.`;

type KeyTarget = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly item?: ApiKeyMetadata;
};
function ApiKeyEditor({
  environmentId,
  item,
  label,
  onSaved,
  onClose,
}: KeyTarget & { readonly onSaved: () => void; readonly onClose: () => void }) {
  const privateLabel = usePrivacyLabel();
  const [name, setName] = useState(item?.name ?? "");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const allowed = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(environmentId));
  const save = useAtomCommand(serverEnvironment.saveApiKey, {
    reportFailure: false,
    reportDefect: false,
  });
  const submit = async () => {
    if (!allowed || inFlight.current) return;
    const input = apiKeySaveInput(name, value, item?.id ?? null);
    if (!input) {
      setError("Enter a name like SERVICE_API_KEY and a different, nonempty key.");
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setValue("");
    setError(null);
    try {
      const result = await save({ environmentId, input });
      if (result._tag === "Success") {
        onSaved();
        return;
      }
      setError(
        apiKeySaveError(
          squashAtomCommandFailure(result),
          item
            ? "Couldn’t replace this key. Refresh the list and try again."
            : "Couldn’t add the key. Check the name and use Replace if it’s already saved.",
        ),
      );
    } catch {
      setError("Couldn’t confirm the save. Check your keys before trying again.");
    } finally {
      Redacted.wipeUnsafe(input.secret);
      inFlight.current = false;
      setBusy(false);
    }
  };
  const saveOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void submit();
  };
  const title = item ? "Replace API key" : "Add API key";
  const hidden = usePrivacyMode();
  const description = item
    ? `Replace ${keyNameLabel(hidden, item.name, item.id)} and keep its expiry and tool connections. Tools already running may keep the old key, which works until you revoke it with its provider.`
    : "Use this key in all private chats until you delete it.";
  const action = busy ? "Saving…" : item ? "Replace key" : "Save key";
  const id = useId();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !inFlight.current) onClose();
      }}
    >
      <DialogPopup>
        <div className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {privateLabel("Computer", environmentId, label)} · {description}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              {!item ? (
                <div className="space-y-1.5">
                  <label className="text-sm font-medium" htmlFor={id + "-name"}>
                    Key name
                  </label>
                  <Input
                    id={id + "-name"}
                    font="mono"
                    onKeyDown={saveOnEnter}
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="SERVICE_API_KEY"
                    disabled={!allowed || busy}
                    value={name}
                    onChange={(event) => setName(event.currentTarget.value)}
                  />
                </div>
              ) : null}
              <div className="space-y-1.5">
                <label className="text-sm font-medium" htmlFor={id + "-value"}>
                  {item ? "New API key" : "API key"}
                </label>
                <SecretInput
                  id={id + "-value"}
                  onKeyDown={saveOnEnter}
                  data-1p-ignore
                  data-bwignore
                  data-lpignore="true"
                  autoCapitalize="off"
                  autoCorrect="off"
                  placeholder="Paste key"
                  disabled={!allowed || busy}
                  value={value}
                  onChange={(event) => setValue(event.currentTarget.value)}
                />
              </div>
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => void submit()}
              disabled={busy || !allowed || !name.trim() || !value.trim()}
            >
              {action}
            </Button>
          </DialogFooter>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

export function ApiKeysSettings({
  selectedEnvironmentId,
}: {
  readonly selectedEnvironmentId: EnvironmentId;
}) {
  const { connectedEnvironments } = useSettingsScope();
  const [editor, setEditor] = useState<KeyTarget | null>(null);
  const registry = useContext(RegistryContext);
  // Both servers own the same synced item. Subscribe independently and
  // keep showing the surviving copy when either machine goes offline.
  const queries = useMemo(
    () =>
      Atom.make((get) =>
        connectedEnvironments.map(({ environmentId, label }) => {
          const atom = serverEnvironment.apiKeys({ environmentId, input: { action: "list" } });
          const result = get(atom);
          return {
            environmentId,
            label,
            data: result._tag === "Failure" ? null : Option.getOrNull(AsyncResult.value(result)),
            failed: result._tag === "Failure",
            refresh: () => registry.refresh(atom),
          };
        }),
      ),
    [registry, connectedEnvironments],
  );
  const hosts = usePrivateComputers(useAtomValue(queries));
  const grouped = new Map<
    string,
    { item: ApiKeyMetadata; environmentId: EnvironmentId; label: string }
  >();
  for (const host of hosts) {
    for (const item of host.data ?? []) {
      const prev = grouped.get(item.id);
      if (
        prev &&
        !prev.item.originalMacCopy &&
        (!item.proposals?.length || prev.item.proposals?.length)
      ) {
        if (item.originalMacCopy) prev.label = "Mac and Remote";
        continue;
      }
      grouped.set(item.id, {
        item,
        environmentId: host.environmentId,
        label: prev?.item.originalMacCopy ? "Mac and Remote" : host.label,
      });
    }
  }
  const rows = [...grouped.values()].toSorted(
    (a, b) =>
      Number(Boolean(b.item.devices)) - Number(Boolean(a.item.devices)) ||
      a.item.label.localeCompare(b.item.label),
  );
  const refresh = () => hosts.forEach((h) => h.refresh());
  const now = useNowMinuteMs();
  const copies = hosts.flatMap((h) => h.data ?? []);
  const items = rows.map((row) => mergeKeyUsage(row.item, copies));
  const catalog = projectKeyRows(items, now);
  const keyRow = (row: Required<KeyTarget>) => (
    <ApiKeyRow
      key={`${row.environmentId}:${row.item.id}`}
      {...row}
      refresh={refresh}
      replace={() => setEditor(row)}
    />
  );
  const manage = (item: ApiKeyMetadata) => keyRow({ ...grouped.get(item.id)!, item });
  // Each computer decides what its own chats ask for, so a key can wait on both.
  const waiting = hosts.flatMap((host) =>
    (host.data ?? []).flatMap((item) =>
      item.proposals?.length
        ? [
            {
              ...grouped.get(item.id)!,
              item: mergeKeyUsage(item, copies),
              environmentId: host.environmentId,
            },
          ]
        : [],
    ),
  );
  const notWaiting = (item: ApiKeyMetadata) => !waiting.some((row) => row.item.id === item.id);
  const others = catalog.other.filter(notWaiting);
  // Keep new secrets bound to the selected provider tab. Never silently
  // switch destinations just because the other computer answered first.
  const target = hosts.find((h) => h.environmentId === selectedEnvironmentId && h.data !== null);
  const canAdd = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(selectedEnvironmentId));
  const source = projectPickerSource(
    target?.data ?? [],
    hosts.filter((h) => !h.failed && h.environmentId !== selectedEnvironmentId),
  );
  const canUseMac = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(source.mac ?? null));
  const mac = canUseMac ? source.mac : undefined;
  return (
    <SettingsSection
      id="api-keys"
      title="API keys"
      headerAction={
        target && canAdd ? (
          <Button
            variant="outline"
            size="xs"
            onClick={() => setEditor({ environmentId: target.environmentId, label: target.label })}
          >
            Add API key
          </Button>
        ) : null
      }
    >
      {editor ? (
        <ApiKeyEditor
          {...editor}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            refresh();
          }}
        />
      ) : null}
      {hosts
        .filter((h) => h.failed)
        .map((h) => (
          <UnreadKeysRow
            key={h.environmentId}
            environmentId={h.environmentId}
            label={h.label}
            retry={h.refresh}
          />
        ))}
      {waiting.map(keyRow)}
      {target?.data && canAdd ? (
        <DefaultKeys
          key={JSON.stringify([selectedEnvironmentId, mac])}
          environmentId={selectedEnvironmentId}
          mac={mac}
          keys={mac ? source.keys : target.data}
          rows={catalog.rows}
          now={now}
          refresh={refresh}
          manage={manage}
        />
      ) : null}
      {rows.length === 0 && hosts.some((h) => !h.failed && h.data === null) ? (
        <ListState loading size="compact" title="Loading saved keys…" />
      ) : null}
      {rows.length === 0 && hosts.every((h) => h.data !== null) ? (
        <ListState
          size="compact"
          title="No saved keys"
          description="Add a key here or ask an agent for a private key card."
        />
      ) : null}
      {target?.data && canAdd ? (
        <details className="group">
          <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
            Other keys <span className="text-muted-foreground">{others.length}</span>
          </summary>
          {others.map(manage)}
        </details>
      ) : (
        items.filter(notWaiting).map(manage)
      )}
    </SettingsSection>
  );
}

/** Keys a computer did not hand over: refused to anything but the owner's app, or not read. */
function UnreadKeysRow(props: { environmentId: EnvironmentId; label: string; retry: () => void }) {
  const refusal = useOwnerActionsRefusal(props.environmentId, props.label);
  return (
    <SettingsRow
      title={`Keys on ${props.label} are unavailable`}
      description={refusal ?? "Could not read these keys. Try again."}
      control={
        refusal !== null ? null : (
          <Button size="sm" variant="outline" onClick={props.retry}>
            Try again
          </Button>
        )
      }
    />
  );
}

function ApiKeyRow(props: {
  readonly replace: () => void;
  readonly item: ApiKeyMetadata;
  readonly label: string;
  readonly environmentId: EnvironmentId;
  readonly refresh: () => void;
}) {
  const { item, environmentId } = props;
  const alone = keyOfOneComputer(item);
  const hidden = usePrivacyMode();
  const name = keyNameLabel(hidden, item.name, item.id);
  const label = keyNameLabel(hidden, item.label, item.id);
  const [openedAt] = useState(Date.now);
  const [editing, setEditing] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [expiresAt, setExpiresAt] = useState(item.expiresAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const options = { reportFailure: false, reportDefect: false };
  const connectionCommand = useAtomCommand(serverEnvironment.connectApiKey, options);
  const update = useAtomCommand(serverEnvironment.updateApiKeyExpiry, options);
  const remove = useAtomCommand(serverEnvironment.deleteApiKey, options);
  const allowed = useAtomValue(serverEnvironment.updateApiKeyExpiry.permissionAtom(environmentId));
  const act = async (
    action: "update" | "delete" | "connect" | "disconnect" | "dismiss",
    connection?: ApiKeyConnection,
    /** The request said that Allow also lets the asking chat's commands get the key. */
    forChat?: true,
  ) => {
    if (busy || !allowed) return false;
    setBusy(true);
    setError(false);
    try {
      const result = await (connection &&
      (action === "connect" || action === "disconnect" || action === "dismiss")
        ? connectionCommand({
            environmentId,
            input: {
              action,
              id: item.id,
              connection,
              ...(action === "connect" && forChat ? { forChat } : {}),
            },
          })
        : action === "delete"
          ? remove({ environmentId, input: { action: "delete", id: item.id } })
          : update({ environmentId, input: { action: "update", id: item.id, expiresAt } }));
      if (result._tag === "Success") props.refresh();
      else setError(true);
      return result._tag === "Success";
    } finally {
      setBusy(false);
    }
  };
  /** Nothing brings a deleted key back. */
  const confirmDelete = async () => {
    const message = `Delete ${label}?\n${apiKeyRemovalNote(item)}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await act("delete");
  };
  return (
    <SettingsRow
      title={
        <span className="wrap-anywhere">
          {name === label ? null : label + " "}
          <span className="font-mono text-xs font-normal text-muted-foreground">{name}</span>
        </span>
      }
      description={
        <>
          {apiKeyDescription({ ...item, proposals: undefined }, props.label)}
          {item.proposals?.map((proposal) => (
            <span
              key={JSON.stringify(proposal.connection)}
              className="mt-1 block wrap-anywhere text-warning-foreground"
            >
              {proposalLine(proposal, alone, hidden)}
            </span>
          ))}
          {item.connections?.map((c) => (
            <span
              key={apiKeyConnectionLabel(c)}
              className="block wrap-anywhere mt-1 text-foreground"
            >
              {apiKeyConnectionLabel(c, alone, hidden)}
            </span>
          ))}
        </>
      }
      status={
        error ? (
          <span role="alert" className="text-destructive">
            Could not update this key. Try again.
          </span>
        ) : undefined
      }
      control={
        // Management stays hidden, not just disabled, outside a direct owner session.
        item.originalMacCopy || !allowed ? null : (
          <div className="flex items-center gap-1.5">
            {item.proposals?.length ? (
              <Button
                size="sm"
                variant={reviewing ? "outline" : "default"}
                disabled={busy}
                aria-expanded={reviewing}
                onClick={() => setReviewing(!reviewing)}
              >
                {reviewing ? "Close" : "Review"}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-expanded={editing}
              onClick={() => {
                setExpiresAt(item.expiresAt);
                setEditing(!editing);
              }}
            >
              {editing ? "Close" : "Manage"}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost-destructive"
              aria-label={`Delete ${label} key`}
              disabled={busy}
              onClick={() => void confirmDelete()}
            >
              <Trash2Icon />
            </Button>
          </div>
        )
      }
    >
      <ProjectActivity item={item} />
      {reviewing && allowed
        ? item.proposals?.map((proposal) => {
            const recipient = apiKeyRecipient(proposal.connection, item.name, alone, name, hidden);
            return (
              <div
                key={JSON.stringify(proposal.connection)}
                className="mt-1 mb-3 flex flex-col gap-3 rounded-lg border p-3 text-sm"
              >
                <p className="wrap-anywhere">
                  {recipient}
                  {proposalChatNote(proposal)} Only allow programs and addresses you trust.
                  {hidden &&
                    " Turn off screen recording privacy to check the details and allow it."}
                </p>
                <ConnectDetails
                  open
                  rows={connectDetails(proposal, item.name, recipient, hidden).slice(1)}
                />
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={busy || hidden}
                    onClick={() => void act("connect", proposal.connection, proposal.forChat)}
                  >
                    Allow
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act("dismiss", proposal.connection)}
                  >
                    Not now
                  </Button>
                </div>
              </div>
            );
          })
        : null}
      {editing && allowed && !item.originalMacCopy ? (
        <div className="flex flex-col gap-3 pt-1 pb-3">
          {item.scope === "all" ? (
            <div>
              <Button
                size="sm"
                variant="outline"
                disabled={!allowed || busy}
                onClick={props.replace}
              >
                Replace key
              </Button>
            </div>
          ) : null}
          {item.connections?.map((c) => {
            const { tool, device } = connectionNames(c, hidden);
            return (
              <div className="flex flex-wrap gap-2 items-center" key={apiKeyConnectionLabel(c)}>
                <div className="flex-1 basis-48 text-sm wrap-anywhere">
                  <div className="font-medium">{alone ? tool : `${tool} · ${device}`}</div>
                  <div className="text-muted-foreground">
                    {apiKeyRecipient(c, item.name, alone, name, hidden)}
                  </div>
                </div>
                {c.kind !== "api" &&
                !c.fileTemplate &&
                c.kind !== "harness" &&
                c.kind !== "mcp" &&
                (c.delivery === "env" || c.delivery === "file") ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void act("connect", { ...c, delivery: c.delivery === "env" ? "file" : "env" })
                    }
                  >
                    {c.delivery === "env" ? "Use private file during run" : "Use environment"}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  aria-label={`Disconnect ${tool}${alone ? "" : ` on ${device}`}`}
                  disabled={busy}
                  onClick={() => void act("disconnect", c)}
                >
                  Disconnect
                </Button>
              </div>
            );
          })}
          <p className="text-sm text-muted-foreground">{apiKeyRemovalNote(item)}</p>
          <ApiKeyExpiryPicker value={expiresAt} onChange={setExpiresAt} disabled={busy} />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={
                busy ||
                expiresAt === item.expiresAt ||
                (expiresAt !== null && expiresAt <= openedAt)
              }
              onClick={() =>
                void act("update").then((saved) => {
                  if (saved) setEditing(false);
                })
              }
            >
              Save
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}
