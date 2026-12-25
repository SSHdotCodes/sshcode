import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { ApiKeyExpiryPicker } from "../chat/ApiKeyExpiryPicker";
import { useAtomValue } from "@effect/atom-react";
import {
  MODAL_SECRET,
  projectProvider,
  type ApiKeyMetadata,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  availableProjectKeys,
  activeKeyApprovals,
  approvalHost,
  keyUsageLines,
  projectDraft,
  projectDraftKey,
  projectEdit,
  projectExpiry,
  projectKeyIntro,
  modalExpiry,
  projectKeyLabel,
  providerSections,
  wipeKeyEdit,
  projectMacNotice,
  projectMacPasteNotice,
  type KeyDraft,
  type ProjectKeyRowView,
} from "@t3tools/client-runtime/secret-request";

import { useRef, useState, type ReactNode } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogTitle,
  DialogPopup,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { SecretInput } from "./SecretInput";

type Props = {
  readonly now?: number;
  readonly environmentId: EnvironmentId;
  readonly keys: readonly ApiKeyMetadata[];
  readonly mac?: EnvironmentId | undefined;
  readonly rows: readonly ProjectKeyRowView[];
  readonly refresh: () => void;
  readonly manage: (item: ApiKeyMetadata) => ReactNode;
};
type Editor = { row?: ProjectKeyRowView; extra?: boolean };

function EditDefault({
  environmentId,
  mac,
  keys,
  edit,
  close,
  refresh,
}: Pick<Props, "environmentId" | "keys" | "mac" | "refresh"> & {
  edit: Editor;
  close: () => void;
}) {
  const [now] = useState(Date.now);
  const [draft, set] = useState(() => projectDraft(edit.row, keys, edit.extra));
  const [secret, setSecret] = useState("");
  const [tokenId, setTokenId] = useState("");
  const modal = !draft.custom && draft.provider.provider === MODAL_SECRET;
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, fail] = useState("");
  const allowed = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(environmentId));
  const save = useAtomCommand(serverEnvironment.saveApiKey, {
    reportFailure: false,
    reportDefect: false,
  });
  const update = (partial: Partial<KeyDraft>) => {
    fail("");
    if (partial.kind !== undefined && partial.kind !== draft.kind) {
      setTokenId("");
      setSecret("");
    }
    const switched =
      (partial.selectedTokenId !== undefined &&
        partial.selectedTokenId !== draft.selectedTokenId) ||
      (partial.kind !== undefined && partial.kind !== draft.kind) ||
      (partial.selected !== undefined && partial.selected !== draft.selected);
    set({ ...draft, ...(switched ? { expiry: undefined } : {}), ...partial });
  };
  const choices = availableProjectKeys(keys, draft);
  const idChoices = modal ? availableProjectKeys(keys, draft, true) : [];
  const pickedId = idChoices.find((x) => x.id === draft.selectedTokenId);
  const provider = projectProvider(projectDraftKey(draft));
  const picked = choices.find((x) => x.id === draft.selected);
  const onMac =
    mac && (draft.original?.macManaged || (draft.kind === "saved" && picked?.macManaged))
      ? mac
      : undefined;
  const currentExpiry = draft.kind === "paste" ? null : modalExpiry(picked, pickedId);
  const previous = draft.expiry ? draft.expiry.previous : currentExpiry;
  const proxy =
    draft.kind === "saved"
      ? picked?.connections?.find((c) => c.kind === "api" && c.providerProxy)
      : undefined;
  const commit = async (remove = false) => {
    if (!allowed || pending.current) return;
    if (onMac && !remove && draft.kind === "paste") return fail(projectMacPasteNotice);
    const input = projectEdit(draft, keys, secret, remove, tokenId);
    if (typeof input === "string") {
      fail(input);
      return;
    }
    pending.current = true;
    setBusy(true);
    setTokenId("");
    setSecret("");
    fail("");
    try {
      const result = await save({
        environmentId:
          (input.action === "assign" || input.action === "modal-default") &&
          onMac &&
          (!remove || draft.original?.macManaged)
            ? onMac
            : environmentId,
        input,
      });
      if (result._tag === "Success") {
        refresh();
        close();
        return;
      }
      refresh();
      fail("Couldn’t save. Check the provider and key, then reopen to see the latest choices.");
    } catch {
      fail("Couldn’t confirm the change. Check your keys, then try again.");
    } finally {
      wipeKeyEdit(input);
      pending.current = false;
      setBusy(false);
    }
  };
  if (!allowed) return null;
  const paste = draft.kind === "paste";
  const title = draft.custom
    ? "Add provider"
    : draft.provider.title + (draft.extra ? " account" : " default");
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !pending.current) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Use this key for project requests in private chats. Agent sign-ins stay on
            subscriptions.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <fieldset disabled={busy} className="space-y-3 text-sm">
            {draft.custom ? (
              <>
                <label className="block">
                  Provider name
                  <Input
                    value={draft.provider.title}
                    maxLength={40}
                    onChange={(e) =>
                      update({ provider: { ...draft.provider, title: e.target.value } })
                    }
                  />
                </label>
                <label className="block">
                  Standard key name
                  <Input
                    value={draft.provider.provider}
                    onChange={(e) => {
                      const provider = e.target.value.toUpperCase();
                      update({ provider: { ...draft.provider, provider }, name: provider });
                    }}
                    placeholder="SERVICE_API_KEY"
                  />
                </label>
                <label className="block">
                  Provider HTTPS origin
                  <Input
                    value={draft.provider.origin}
                    placeholder="https://api.example.com"
                    onChange={(e) =>
                      update({ provider: { ...draft.provider, origin: e.target.value } })
                    }
                  />
                </label>
              </>
            ) : null}
            {draft.extra ? (
              <label className="block">
                Account name
                <Input
                  value={draft.account}
                  maxLength={48}
                  onChange={(e) => update({ account: e.target.value })}
                />
              </label>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={!paste ? "secondary" : "outline"}
                aria-pressed={!paste}
                onClick={() => {
                  setSecret("");
                  update({ kind: "saved" });
                }}
              >
                Saved keys
              </Button>
              <Button
                size="sm"
                variant={paste ? "secondary" : "outline"}
                aria-pressed={paste}
                onClick={() => update({ kind: "paste" })}
              >
                Paste new key
              </Button>
            </div>
            {paste ? (
              <>
                {modal ? (
                  <label className="block">
                    MODAL_TOKEN_ID
                    <SecretInput
                      value={tokenId}
                      placeholder="Paste token ID"
                      onChange={(e) => setTokenId(e.target.value)}
                    />
                  </label>
                ) : (
                  <label className="block">
                    Saved key name
                    <Input
                      value={draft.name}
                      onChange={(e) => update({ name: e.target.value.toUpperCase() })}
                    />
                  </label>
                )}
                <label className="block">
                  {modal ? "MODAL_TOKEN_SECRET" : "New API key"}
                  <SecretInput
                    value={secret}
                    placeholder="Paste key"
                    onChange={(e) => setSecret(e.target.value)}
                  />
                </label>
                <p className="text-xs text-muted-foreground">Saved for all private chats.</p>
              </>
            ) : (
              <>
                {modal ? (
                  <label className="block">
                    MODAL_TOKEN_ID
                    <select
                      className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2 text-foreground"
                      value={draft.selectedTokenId}
                      onChange={(e) => update({ selectedTokenId: e.target.value })}
                    >
                      <option value="">Choose a key…</option>
                      {idChoices.map((item) => (
                        <option key={item.id} value={item.id} disabled={item.id === draft.selected}>
                          {item.name} · {projectExpiry(item, now).expiry}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="block">
                  {modal ? "MODAL_TOKEN_SECRET" : "Saved key"}
                  <select
                    className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2 text-foreground"
                    value={draft.selected}
                    onChange={(e) => update({ selected: e.target.value })}
                  >
                    <option value="">Choose a key…</option>
                    {choices.map((item) => (
                      <option
                        key={item.id}
                        value={item.id}
                        disabled={item.id === draft.selectedTokenId}
                      >
                        {item.name} · {projectExpiry(item, now).expiry}
                      </option>
                    ))}
                  </select>
                </label>
                {!choices.length || (modal && !idChoices.length) ? (
                  <p className="text-muted-foreground">
                    No eligible keys here. Paste a new key or manage existing keys on the Mac.
                  </p>
                ) : null}
              </>
            )}
            {paste || (picked && (!modal || pickedId)) ? (
              <>
                {!paste ? (
                  <p className="text-xs text-muted-foreground">
                    {modal
                      ? "The earlier expiry is shown. Changing it updates both keys everywhere they’re used."
                      : "This expiry applies everywhere this saved key is used."}
                  </p>
                ) : null}
                <ApiKeyExpiryPicker
                  key={paste ? "paste" : draft.selected + ":" + draft.selectedTokenId}
                  value={draft.expiry ? draft.expiry.expiresAt : currentExpiry}
                  onChange={(expiresAt) => update({ expiry: { previous, expiresAt } })}
                  disabled={busy}
                />
              </>
            ) : null}
            <p className="wrap-anywhere text-xs text-muted-foreground">
              {provider
                ? "Project requests go to " + provider.origin + "."
                : "Enter a trusted HTTPS address."}
              {proxy
                ? " Your approved proxy on " +
                  proxy.device +
                  " receives the key at " +
                  proxy.target +
                  "."
                : ""}
            </p>
            {onMac ? (
              <p className="text-xs text-muted-foreground">
                {paste ? projectMacPasteNotice : projectMacNotice}
              </p>
            ) : null}
            {(draft.original && draft.selected !== draft.original.id) ||
            (draft.original && paste) ? (
              <p className="text-xs text-muted-foreground">The previous key stays in Other keys.</p>
            ) : null}
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : null}
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          {draft.original ? (
            <Button variant="ghost" disabled={busy} onClick={() => void commit(true)}>
              {draft.extra ? "Remove account" : "Clear default"}
            </Button>
          ) : null}
          <Button variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            disabled={
              busy ||
              !provider ||
              (paste
                ? !!onMac || !secret.trim() || (modal && !tokenId.trim())
                : !picked || (modal && (!pickedId || pickedId.id === picked.id)))
            }
            onClick={() => void commit()}
          >
            {busy ? "Saving…" : draft.extra ? "Save account" : "Save default"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ProjectActivity({ item }: { item: ApiKeyMetadata }) {
  const lines = keyUsageLines(item);
  return lines.length || item.projectUsageUnavailable ? (
    <div className="my-2 space-y-1 text-xs text-muted-foreground">
      <p>Project requests through SSHCode</p>
      {lines.map(({ id, line }) => (
        <p key={id} className="wrap-anywhere text-foreground">
          {line}
        </p>
      ))}
      {item.projectUsageUnavailable ? (
        <p role="alert">Some project usage couldn’t be recorded.</p>
      ) : null}
    </div>
  ) : null;
}

function AccessList({
  approvals,
  environmentId,
  mac,
  refresh,
}: {
  approvals: ReturnType<typeof activeKeyApprovals>;
  environmentId: EnvironmentId;
  mac: EnvironmentId | undefined;
  refresh: () => void;
}) {
  const allowed = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(environmentId));
  const revoke = useAtomCommand(serverEnvironment.saveApiKey, {
    reportFailure: false,
    reportDefect: false,
  });
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const privateLabel = usePrivacyLabel();
  const lock = useRef(false);
  const remove = async (approval: (typeof approvals)[number]) => {
    const host = approvalHost(approval, environmentId, mac);
    if (!allowed || !host || lock.current) return;
    lock.current = true;
    setPending(approval.id);
    setFailed(false);
    try {
      const result = await revoke({
        environmentId: host,
        input: { action: "revoke-project", approvalId: approval.id },
      });
      if (result._tag !== "Success") setFailed(true);
      refresh();
    } finally {
      lock.current = false;
      setPending(null);
    }
  };
  if (!allowed || !approvals.length) return null;
  return (
    <section className="mt-3 border-t border-border pt-3">
      <h3 className="text-sm font-medium">Key approvals</h3>
      <div className="mt-1 divide-y divide-border/60">
        {approvals.map((a) => {
          const title = privateLabel(a.paths.length > 0 ? "Project" : "Chat", a.id, a.title);
          return (
            <div key={a.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0 space-y-0.5 wrap-anywhere">
                <div className="text-sm">
                  {title}
                  <span className="ml-2 text-xs text-muted-foreground">{a.scope}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {a.keys} · {a.date}
                </p>
                {a.paths.map((path) => (
                  <p key={path} className="text-xs text-muted-foreground">
                    {privateLabel("Folder", path, path)}
                  </p>
                ))}
              </div>
              {approvalHost(a, environmentId, mac) ? (
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={"Revoke " + a.keys + " for " + title}
                  disabled={pending !== null}
                  onClick={() => void remove(a)}
                >
                  {pending === a.id ? "Revoking…" : "Revoke"}
                </Button>
              ) : (
                <span className="shrink-0 text-xs text-muted-foreground">Managed on Mac</span>
              )}
            </div>
          );
        })}
      </div>
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          Couldn’t revoke access. Check the owner connection and try again.
        </p>
      ) : null}
    </section>
  );
}
export function DefaultKeys({
  environmentId,
  mac,
  keys,
  rows,
  refresh,
  manage,
  now = Date.now(),
}: Props) {
  const [edit, setEdit] = useState<Editor | null>(null);
  const allowed = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(environmentId));
  const [open, toggle] = useState<string | null>(null);
  const expiring = rows.filter((r) => r.warning && !r.key.account);
  const [showMore, setMore] = useState(false);
  const { chosen, more } = providerSections(rows);
  const renderRow = (row: ProjectKeyRowView) => {
    const item = row.item;
    const canPick = allowed && (!item || keys.some((x) => x.id === item.id && !x.originalMacCopy));
    return (
      <div className="py-2.5" key={item?.id ?? row.provider.provider}>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-0 flex-1 text-sm">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{row.title}</span>
              {item ? (
                <>
                  <span className="wrap-anywhere font-mono text-xs">{projectKeyLabel(row)}</span>
                  <span
                    className={
                      row.warning
                        ? "text-xs text-warning-foreground"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {row.expiry}
                  </span>
                </>
              ) : !canPick ? (
                <span className="text-xs text-muted-foreground">No default</span>
              ) : null}
            </div>
            {row.conflict ? (
              <p role="alert" className="text-xs text-warning-foreground">
                Two choices match. Clear one to use this default.
              </p>
            ) : null}
            {item?.originalMacCopy ? (
              <p className="text-xs text-muted-foreground">Managed on Mac</p>
            ) : null}
            {item?.proposals?.length ? (
              <p className="text-xs text-warning-foreground">Connection requested</p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {item ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={"Manage " + row.title}
                aria-expanded={open === item.id}
                onClick={() => toggle(open === item.id ? null : item.id)}
              >
                {open === item.id ? "Close" : item.projectUsage?.length ? "Usage & keys" : "Manage"}
              </Button>
            ) : null}
            {canPick ? (
              <Button
                size="xs"
                variant="outline"
                aria-label={(item ? "Change " : "Choose ") + row.title}
                onClick={() => setEdit({ row })}
              >
                {item ? "Change" : "Choose"}
              </Button>
            ) : null}
            {canPick && item && !row.key.account ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={"Add " + row.title + " account"}
                onClick={() => setEdit({ row, extra: true })}
              >
                + Account
              </Button>
            ) : null}
          </div>
        </div>
        {item && open === item.id ? (
          <>
            {row.tokenId && !row.incomplete ? manage(row.tokenId) : null}
            {manage(item)}
          </>
        ) : null}
      </div>
    );
  };
  return (
    <div className="px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Default keys</h3>
        {allowed ? (
          <Button size="xs" variant="outline" onClick={() => setEdit({})}>
            Add provider
          </Button>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{projectKeyIntro}</p>
      {expiring.map((r) => (
        <p
          role="status"
          key={r.item?.id}
          className="mt-2 wrap-anywhere text-xs text-warning-foreground"
        >
          {r.title} · {projectKeyLabel(r)} · {r.expiry}
        </p>
      ))}
      <div className="mt-2 divide-y divide-border/60">
        {chosen.map(renderRow)}
        {more.length ? (
          <Button
            size="xs"
            variant="ghost"
            className="w-full justify-between"
            aria-label="More providers"
            aria-expanded={showMore}
            onClick={() => setMore(!showMore)}
          >
            More providers{" "}
            <span className="text-muted-foreground">{showMore ? "Hide" : more.length}</span>
          </Button>
        ) : null}
        {showMore ? more.map(renderRow) : null}
      </div>
      <AccessList
        approvals={activeKeyApprovals(keys, now)}
        environmentId={environmentId}
        mac={mac}
        refresh={refresh}
      />
      {edit && allowed ? (
        <EditDefault
          edit={edit}
          keys={keys}
          mac={mac}
          environmentId={environmentId}
          refresh={refresh}
          close={() => setEdit(null)}
        />
      ) : null}
    </div>
  );
}
