import { ApiKeyExpiryPicker } from "../threads/ApiKeyExpiryPicker";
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

import { useState, useRef, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { AppSheet } from "../../components/AppSheet";
import { MaterialButton } from "../../components/MaterialButton";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ListRow } from "../../components/ListRow";
import { ListRowLayout } from "../../components/ListRowLayout";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly rows: readonly ProjectKeyRowView[];
  readonly keys: readonly ApiKeyMetadata[];
  readonly mac?: EnvironmentId | undefined;
  readonly refresh: () => void;
  readonly manage: (item: ApiKeyMetadata) => ReactNode;
  readonly now: number;
}

function Field({
  label,
  value,
  change,
  disabled,
  secret = false,
  hint,
  limit,
}: {
  label: string;
  value: string;
  change: (v: string) => void;
  disabled: boolean;
  secret?: boolean;
  hint?: string | undefined;
  limit?: number;
}) {
  return (
    <View className="gap-1.5">
      <Text className="font-t3-medium text-sm text-foreground">{label}</Text>
      <TextInput
        accessibilityLabel={label}
        autoComplete="off"
        autoCorrect={false}
        autoCapitalize="none"
        textContentType="none"
        spellCheck={false}
        secureTextEntry={secret}
        editable={!disabled}
        value={value}
        onChangeText={change}
        className="rounded-xl border border-border px-3 py-3 text-base text-foreground"
        placeholder={hint}
        maxLength={limit}
      />
    </View>
  );
}
function KeySheet({
  environmentId,
  mac,
  keys,
  row,
  now,
  close,
  refresh,
  manage,
}: Omit<Props, "rows" | "manage"> & {
  row?: ProjectKeyRowView | undefined;
  close: () => void;
  manage: (id: string) => void;
}) {
  const [draft, set] = useState(() => projectDraft(row, keys));
  const [secret, setSecret] = useState("");
  const [tokenId, setTokenId] = useState("");
  const modal = !draft.custom && draft.provider.provider === MODAL_SECRET;
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, fail] = useState("");
  const [picking, pick] = useState(!draft.original && !modal);
  const [pickingId, pickId] = useState(false);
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
  const selected = choices.find((x) => x.id === draft.selected);
  const onMac =
    mac && (draft.original?.macManaged || (draft.kind === "saved" && selected?.macManaged))
      ? mac
      : undefined;
  const currentExpiry = draft.kind === "paste" ? null : modalExpiry(selected, pickedId);
  const previous = draft.expiry ? draft.expiry.previous : currentExpiry;
  const proxy =
    draft.kind === "saved"
      ? selected?.connections?.find((c) => c.kind === "api" && c.providerProxy)
      : undefined;
  const submit = async (remove = false) => {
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
      const res = await save({
        environmentId:
          input.action === "assign" && onMac && (!remove || draft.original?.macManaged)
            ? onMac
            : environmentId,
        input,
      });
      if (res._tag === "Success") {
        refresh();
        close();
        return;
      }
      refresh();
      fail("Couldn’t save. Check the key and provider, then reopen for the latest choices.");
    } catch {
      fail("Couldn’t confirm the change. Check your keys before retrying.");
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
    <AppSheet
      title={title}
      onClose={() => {
        if (!pending.current) close();
      }}
      hideHeaderAction={busy}
      preventNativeDismiss={busy}
    >
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-3 p-5 pb-8"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      >
        {draft.custom ? (
          <>
            <Field
              label="Provider name"
              limit={40}
              disabled={busy}
              value={draft.provider.title}
              change={(title) => update({ provider: { ...draft.provider, title } })}
            />
            <Field
              label="Standard key name"
              hint="SERVICE_API_KEY"
              disabled={busy}
              value={draft.provider.provider}
              change={(s) => {
                const provider = s.toUpperCase();
                update({ provider: { ...draft.provider, provider }, name: provider });
              }}
            />
            <Field
              label="Provider HTTPS origin"
              hint="https://api.example.com"
              disabled={busy}
              value={draft.provider.origin}
              change={(origin) => update({ provider: { ...draft.provider, origin } })}
            />
          </>
        ) : null}
        {draft.extra ? (
          <Field
            label="Account name"
            limit={48}
            value={draft.account}
            disabled={busy}
            change={(account) => update({ account })}
          />
        ) : null}
        {paste ? (
          <>
            {modal ? (
              <Field
                label="MODAL_TOKEN_ID"
                disabled={busy}
                secret
                value={tokenId}
                hint="Paste token ID"
                change={setTokenId}
              />
            ) : (
              <Field
                label="Saved key name"
                disabled={busy}
                value={draft.name}
                change={(n) => update({ name: n.toUpperCase() })}
              />
            )}
            <Field
              label={modal ? "MODAL_TOKEN_SECRET" : "New API key"}
              hint="Paste key"
              disabled={busy}
              secret
              value={secret}
              change={setSecret}
            />
            <Text className="text-sm text-foreground-muted">Saved for all private chats.</Text>
          </>
        ) : (
          <>
            {modal ? (
              <>
                <ListRow
                  label="MODAL_TOKEN_ID"
                  description={pickedId?.name ?? "Choose saved key"}
                  disabled={busy}
                  onPress={() => {
                    pick(false);
                    pickId(!pickingId);
                  }}
                />
                {pickingId ? (
                  <View>
                    {idChoices.map((item) => (
                      <ListRow
                        key={item.id}
                        label={item.name}
                        description={projectExpiry(item, now).expiry}
                        disabled={busy || item.id === draft.selected}
                        onPress={() => {
                          update({ selectedTokenId: item.id });
                          pickId(false);
                        }}
                      />
                    ))}
                    {!idChoices.length ? (
                      <Text className="text-sm text-foreground-muted">
                        No saved token ID. Paste both parts.
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </>
            ) : null}
            <ListRow
              label={modal ? "MODAL_TOKEN_SECRET" : (selected?.name ?? "Choose saved key")}
              description={
                modal
                  ? (selected?.name ?? "Choose saved key")
                  : selected
                    ? projectExpiry(selected, now).expiry
                    : undefined
              }
              onPress={() => {
                pickId(false);
                pick(!picking);
              }}
              disabled={busy}
            />
            {picking ? (
              <View>
                {choices.map((item) => (
                  <ListRow
                    key={item.id}
                    label={item.name}
                    description={projectExpiry(item, now).expiry}
                    disabled={busy || item.id === draft.selectedTokenId}
                    onPress={() => {
                      update({ selected: item.id });
                      pick(false);
                    }}
                  />
                ))}
                {!choices.length ? (
                  <Text className="text-sm text-foreground-muted">
                    No eligible keys. Paste a key or manage existing keys on Mac.
                  </Text>
                ) : null}
              </View>
            ) : null}
          </>
        )}
        {paste || (selected && (!modal || pickedId)) ? (
          <>
            {!paste ? (
              <Text className="text-sm text-foreground-muted">
                {modal
                  ? "The earlier expiry is shown. Changing it updates both keys everywhere they’re used."
                  : "This expiry applies everywhere this saved key is used."}
              </Text>
            ) : null}
            <ApiKeyExpiryPicker
              key={paste ? "paste" : draft.selected + ":" + draft.selectedTokenId}
              value={draft.expiry ? draft.expiry.expiresAt : currentExpiry}
              onChange={(expiresAt) => update({ expiry: { previous, expiresAt } })}
              disabled={busy}
            />
          </>
        ) : null}
        <MaterialButton
          tone="secondary"
          label={paste ? "Use saved key" : "Paste new key"}
          disabled={busy}
          onPress={() => {
            setSecret("");
            update({ kind: paste ? "saved" : "paste" });
            pick(true);
          }}
        />
        <Text className="text-sm text-foreground-muted">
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
        </Text>
        {onMac ? (
          <Text className="text-sm text-foreground-muted">
            {paste ? projectMacPasteNotice : projectMacNotice}
          </Text>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        <MaterialButton
          tone="primary"
          label={draft.extra ? "Save account" : "Save default"}
          onPress={() => void submit()}
          disabled={
            busy ||
            !provider ||
            (paste
              ? !!onMac || !secret.trim() || (modal && !tokenId.trim())
              : !selected || (modal && (!pickedId || pickedId.id === selected.id)))
          }
          loading={busy}
          fullWidth
        />
        {draft.original && !draft.extra ? (
          <MaterialButton
            label="Add account"
            disabled={busy}
            onPress={() => {
              setSecret("");
              setTokenId("");
              set(projectDraft(row, keys, true));
              pickId(false);
              pick(!modal);
              fail("");
            }}
          />
        ) : null}
        {draft.original ? (
          <>
            {row?.tokenId && !row.incomplete ? (
              <MaterialButton
                label="Manage token ID"
                disabled={busy}
                onPress={() => manage(row.tokenId!.id)}
              />
            ) : null}
            {draft.original.originalMacCopy ? null : (
              <MaterialButton
                label={modal && !row?.incomplete ? "Manage token secret" : "Manage saved key"}
                disabled={busy}
                onPress={() => {
                  if (draft.original) manage(draft.original.id);
                }}
              />
            )}
            <MaterialButton
              tone="text"
              label={draft.extra ? "Remove account" : "Clear default"}
              disabled={busy}
              onPress={() => void submit(true)}
            />
          </>
        ) : null}
      </ScrollView>
    </AppSheet>
  );
}

export function ProjectActivity({ item }: { item: ApiKeyMetadata }) {
  const lines = keyUsageLines(item);
  return lines.length || item.projectUsageUnavailable ? (
    <View className="gap-1 px-4 pb-2">
      <Text className="text-xs text-foreground-muted">Project requests through SSHCode</Text>
      {lines.map(({ id, line }) => (
        <Text key={id} className="text-xs text-foreground">
          {line}
        </Text>
      ))}
      {item.projectUsageUnavailable ? (
        <Text className="text-xs text-warning-foreground">
          Some project usage couldn’t be recorded.
        </Text>
      ) : null}
    </View>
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
    <View className="gap-1 px-4 py-3">
      <Text className="font-t3-medium text-base text-foreground">Key approvals</Text>
      {approvals.map((a) => (
        <View key={a.id} className="flex-row items-center gap-3 py-2">
          <View className="flex-1 gap-0.5">
            <Text className="font-t3-medium text-sm text-foreground">{a.title}</Text>
            <Text className="text-sm text-foreground-muted">
              {a.scope} · {a.keys}
            </Text>
            <Text className="text-xs text-foreground-muted">{a.date}</Text>
            {a.paths.map((path) => (
              <Text key={path} className="text-xs text-foreground-muted">
                {path}
              </Text>
            ))}
          </View>
          {approvalHost(a, environmentId, mac) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={"Revoke " + a.keys + " for " + a.title}
              className="min-h-11 justify-center"
              disabled={pending !== null}
              onPress={() => void remove(a)}
            >
              <Text className="font-t3-medium text-sm text-foreground">
                {pending === a.id ? "Revoking…" : "Revoke"}
              </Text>
            </Pressable>
          ) : (
            <Text className="text-xs text-foreground-muted">Managed on Mac</Text>
          )}
        </View>
      ))}
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          Couldn’t revoke access. Check the owner connection and try again.
        </Text>
      ) : null}
    </View>
  );
}
export function DefaultKeys({ environmentId, mac, keys, rows, refresh, manage, now }: Props) {
  const [edit, setEdit] = useState<ProjectKeyRowView | "add" | null>(null);
  const [open, expand] = useState<string | null>(null);
  const [showMore, setMore] = useState(false);
  const { chosen, more } = providerSections(rows);
  const renderRow = (row: ProjectKeyRowView) => {
    const item = row.item;
    const description = [
      item ? projectKeyLabel(row) + " · " + row.expiry : "Choose",
      item?.originalMacCopy ? "Managed on Mac" : null,
      item?.proposals?.length || row.tokenId?.proposals?.length ? "Connection requested" : null,
      row.conflict ? "Two choices match. Clear one." : null,
    ]
      .filter(Boolean)
      .join("\n");
    return (
      <View key={item?.id ?? row.provider.provider}>
        {item?.originalMacCopy && !keys.some((k) => k.id === item.id && !k.originalMacCopy) ? (
          <ListRowLayout label={row.title} description={description} />
        ) : (
          <ListRow label={row.title} description={description} onPress={() => setEdit(row)} />
        )}
        {row.tokenId && !row.incomplete ? (
          open === row.tokenId.id ? (
            manage(row.tokenId)
          ) : (
            <ProjectActivity item={row.tokenId} />
          )
        ) : null}
        {item && open === item.id ? manage(item) : null}
        {item && open !== item.id ? <ProjectActivity item={item} /> : null}
      </View>
    );
  };
  return (
    <View>
      <View className="gap-1 px-4 py-3">
        <Text className="font-t3-medium text-base text-foreground">Default keys</Text>
        <Text className="text-sm text-foreground-muted">{projectKeyIntro}</Text>
        {rows
          .filter((r) => r.warning && !r.key.account)
          .map((r) => (
            <Text key={r.item?.id} className="text-sm text-warning-foreground">
              {r.title} · {projectKeyLabel(r)} · {r.expiry}
            </Text>
          ))}
      </View>
      {chosen.map(renderRow)}
      {more.length ? (
        <ListRow
          label="More providers"
          description={showMore ? "Hide providers" : String(more.length)}
          onPress={() => setMore(!showMore)}
        />
      ) : null}
      {showMore ? more.map(renderRow) : null}
      <AccessList
        approvals={activeKeyApprovals(keys, now)}
        environmentId={environmentId}
        mac={mac}
        refresh={refresh}
      />
      <ListRow label="Add provider" onPress={() => setEdit("add")} />
      {edit ? (
        <KeySheet
          row={edit === "add" ? undefined : edit}
          keys={keys}
          mac={mac}
          environmentId={environmentId}
          refresh={refresh}
          now={now}
          close={() => setEdit(null)}
          manage={(id) => {
            setEdit(null);
            expand(id);
          }}
        />
      ) : null}
    </View>
  );
}
