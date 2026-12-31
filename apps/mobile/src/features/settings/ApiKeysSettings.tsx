import { useAtomValue } from "@effect/atom-react";
import type { ApiKeyConnection, ApiKeyMetadata, EnvironmentId } from "@t3tools/contracts";
import {
  apiKeySaveInput,
  projectKeyRows,
  projectPickerSource,
  apiKeyDescription,
  apiKeyConnectionLabel,
  apiKeyRecipient,
  keyOfOneComputer,
  proposalChatNote,
} from "@t3tools/client-runtime/secret-request";
import * as Redacted from "effect/Redacted";
import { useState, useRef } from "react";
import { Alert, Platform, ScrollView, View } from "react-native";
import type { AppSymbolName } from "../../components/AppSymbol";
import { AppSheet } from "../../components/AppSheet";
import { MaterialButton } from "../../components/MaterialButton";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ListRow } from "../../components/ListRow";
import { ListRowLayout } from "../../components/ListRowLayout";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApiKeyExpiryPicker } from "../threads/ApiKeyExpiryPicker";
import { RequestActionButton } from "../threads/RequestActionButton";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { useVisibleMinuteClock } from "../threads/use-visible-second-clock";
import { DefaultKeys, ProjectActivity } from "./DefaultKeys";

const KEY_ICON: AppSymbolName = { ios: "key.horizontal", android: "lock" };

const KEPT_COPY_NOTE =
  "A tool that already received it can keep using it until you revoke the key with its provider.";

/** What removing access does, without promising to recall a copy a tool already has. */
const apiKeyRemovalNote = (item: Pick<ApiKeyMetadata, "connections">) =>
  `${item.connections?.length ? "Disconnect or Delete stops" : "Delete stops"} SSHCode from sharing this key. ${KEPT_COPY_NOTE}`;

function ApiKeyEditor({
  environmentId,
  item,
  onSaved,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly item?: ApiKeyMetadata;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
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
        item
          ? "Couldn’t replace this key. Refresh the list and try again."
          : "Couldn’t add the key. Check the name and use Replace if it’s already saved.",
      );
    } catch {
      setError("Couldn’t confirm the save. Check your keys before trying again.");
    } finally {
      Redacted.wipeUnsafe(input.secret);
      inFlight.current = false;
      setBusy(false);
    }
  };
  const title = item ? "Replace API key" : "Add API key";
  const description = item
    ? `Replace ${item.name} and keep its expiry and tool connections. Tools already running may keep the old key, which works until you revoke it with its provider.`
    : "Use this key in all private chats until you delete it.";
  const action = busy ? "Saving…" : item ? "Replace key" : "Save key";
  return (
    <AppSheet title={title} onClose={onClose} hideHeaderAction={busy} preventNativeDismiss={busy}>
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-3 p-5 pb-8"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      >
        <Text className="text-sm text-foreground-muted">{description}</Text>
        {!item ? (
          <View className="gap-1.5">
            <Text className="text-sm font-t3-medium text-foreground">Key name</Text>
            <TextInput
              accessibilityLabel="Key name"
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect={false}
              spellCheck={false}
              value={name}
              onChangeText={setName}
              editable={!busy && allowed}
              placeholder="SERVICE_API_KEY"
              className="rounded-xl border border-border px-3 py-3 text-base text-foreground"
            />
          </View>
        ) : null}
        <View className="gap-1.5">
          <Text className="text-sm font-t3-medium text-foreground">
            {item ? "New API key" : "API key"}
          </Text>
          <TextInput
            accessibilityLabel={item ? "New API key" : "API key"}
            secureTextEntry
            autoCorrect={false}
            autoCapitalize="none"
            textContentType="none"
            autoComplete="off"
            value={value}
            onChangeText={setValue}
            editable={!busy && allowed}
            placeholder="Paste key"
            className="rounded-xl border border-border px-3 py-3 text-base text-foreground"
            returnKeyType="done"
            onSubmitEditing={() => void submit()}
          />
        </View>
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        <MaterialButton
          tone="primary"
          label={action}
          onPress={() => void submit()}
          disabled={busy || !allowed || !name.trim() || !value.trim()}
          loading={busy}
          fullWidth
        />
      </ScrollView>
    </AppSheet>
  );
}

export function ApiKeysSettings({
  environmentId,
  macId,
}: {
  readonly environmentId: EnvironmentId;
  readonly macId?: EnvironmentId | undefined;
}) {
  const [editor, setEditor] = useState<{
    environmentId: EnvironmentId;
    item?: ApiKeyMetadata;
  } | null>(null);
  const allowed = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(environmentId));
  const [expanded, setExpanded] = useState(false);
  const now = useVisibleMinuteClock();
  // The list refreshes every minute and after each change, so it needs no refresh control.
  const keys = useEnvironmentQuery(
    serverEnvironment.apiKeys({ environmentId, input: { action: "list" } }),
  );
  const canUseMac = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(macId ?? null));
  const lookup =
    allowed &&
    !keys.error &&
    canUseMac &&
    macId !== environmentId &&
    keys.data?.some((item) => item.macManaged && item.originalMacCopy)
      ? macId
      : undefined;
  const owner = useEnvironmentQuery(
    lookup ? serverEnvironment.apiKeys({ environmentId: lookup, input: { action: "list" } }) : null,
  );
  if (keys.error) {
    return (
      <ListRow
        icon={KEY_ICON}
        label="Could not load API keys"
        description="Connect directly as the owner and tap to retry."
        onPress={keys.refresh}
      />
    );
  }
  if (keys.data === null) {
    return <ListRowLayout icon={KEY_ICON} label="API keys" description="Loading saved keys…" />;
  }
  const catalog = projectKeyRows(keys.data, now);
  const source = projectPickerSource(
    keys.data,
    lookup && !owner.error ? [{ environmentId: lookup, data: owner.data }] : [],
  );
  const renderKey = (item: ApiKeyMetadata) => {
    const macItem =
      source.mac && item.macManaged
        ? source.keys.find(
            (candidate) =>
              candidate.id === item.id &&
              candidate.storedOn === "Mac" &&
              candidate.macManaged &&
              !candidate.originalMacCopy,
          )
        : undefined;
    const target = macItem ? source.mac! : environmentId;
    const managed = macItem ?? item;
    return (
      <ApiKeyRow
        key={target + ":" + managed.id + ":" + managed.expiresAt}
        item={managed}
        environmentId={target}
        refresh={() => {
          keys.refresh();
          if (target !== environmentId) owner.refresh();
        }}
        replace={() => setEditor({ environmentId: target, item: managed })}
      />
    );
  };
  const pending = catalog.other.some((x) => x.proposals?.length);
  return (
    <>
      {allowed ? (
        <DefaultKeys
          key={JSON.stringify([environmentId, source.mac])}
          environmentId={environmentId}
          keys={source.keys}
          mac={source.mac}
          rows={source.mac ? projectKeyRows(source.keys, now).rows : catalog.rows}
          refresh={() => {
            keys.refresh();
            if (source.mac) owner.refresh();
          }}
          now={now}
          manage={renderKey}
        />
      ) : null}
      {allowed ? (
        <ListRow icon={KEY_ICON} label="Add API key" onPress={() => setEditor({ environmentId })} />
      ) : null}
      {allowed ? (
        <>
          <ListRow
            label="Other keys"
            detail={String(catalog.other.length)}
            description={pending ? "Connection requested" : expanded ? "Hide keys" : "Show keys"}
            onPress={() => setExpanded(!expanded)}
          />
          {expanded || pending ? catalog.other.map(renderKey) : null}
        </>
      ) : (
        keys.data.map(renderKey)
      )}
      {editor &&
      (editor.environmentId === environmentId
        ? allowed
        : editor.environmentId === source.mac && canUseMac) ? (
        <ApiKeyEditor
          {...editor}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            keys.refresh();
            if (editor.environmentId !== environmentId) owner.refresh();
          }}
        />
      ) : null}
    </>
  );
}

function ApiKeyRow(props: {
  readonly replace: () => void;
  readonly item: ApiKeyMetadata;
  readonly environmentId: EnvironmentId;
  readonly refresh: () => void;
}) {
  const { item, environmentId } = props;
  const alone = keyOfOneComputer(item);
  const [openedAt] = useState(Date.now);
  const [editing, setEditing] = useState(false);
  const [expiresAt, setExpiresAt] = useState(item.expiresAt);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"update" | "delete" | null>(null);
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
    if (busy || !allowed) return;
    setBusy(true);
    setFailed(null);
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
      if (result._tag === "Success") {
        setEditing(false);
        props.refresh();
      } else setFailed(action === "delete" ? "delete" : "update");
    } finally {
      setBusy(false);
    }
  };
  const confirmDelete = () =>
    Alert.alert(
      `Delete ${item.name}?`,
      `Agents will have to ask for this key again. ${KEPT_COPY_NOTE}`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => void act("delete") },
      ],
    );
  return (
    <View>
      <ListRow
        icon={KEY_ICON}
        label={item.name === item.label ? item.name : `${item.label} · ${item.name}`}
        description={apiKeyDescription(item)}
        disabled={!allowed || item.originalMacCopy}
        onPress={() => {
          setExpiresAt(item.expiresAt);
          setEditing(!editing);
        }}
      />
      <ProjectActivity item={item} />
      {/* Management stays hidden, not just disabled, outside a direct owner session. */}
      {editing && allowed && !item.originalMacCopy ? (
        <>
          <View className="gap-3 px-4 pb-1">
            {item.proposals?.map(({ connection: c, args, publicOptions, forChat }) => (
              <View key={"proposal-" + apiKeyConnectionLabel(c)} className="gap-2">
                <Text className="text-sm font-medium text-foreground">
                  {`Connect ${c.tool}${alone ? "" : ` on ${c.device}`}?`}
                </Text>
                <Text selectable className="text-sm text-foreground-muted">
                  {apiKeyConnectionLabel(c, alone)}
                  {c.baseVariable ? " · " + c.baseVariable : ""}
                </Text>
                <Text selectable className="text-sm font-medium text-foreground">
                  {apiKeyRecipient(c, item.name, alone)}
                  {proposalChatNote({ forChat })} Only connect programs and services you trust.
                </Text>
                {c.fileTemplate ? (
                  <Text selectable className="text-sm text-foreground-muted">
                    {c.fileTemplate}
                  </Text>
                ) : null}
                {publicOptions?.length ? (
                  <Text selectable className="font-mono text-xs text-foreground">
                    {publicOptions
                      .map(({ name, value }) => name + " = " + JSON.stringify(value))
                      .join("\n")}
                  </Text>
                ) : null}
                {args.length ? (
                  <Text selectable className="font-mono text-xs text-foreground">
                    {JSON.stringify(args)}
                  </Text>
                ) : null}
                <View className="flex-row flex-wrap gap-2">
                  <RequestActionButton
                    label="Connect"
                    accessibilityLabel={`Connect ${c.tool}${alone ? "" : ` on ${c.device}`}`}
                    tone="secondary"
                    disabled={busy}
                    onPress={() => void act("connect", c, forChat)}
                  />
                  <RequestActionButton
                    label="Dismiss"
                    tone="secondary"
                    disabled={busy}
                    onPress={() => void act("dismiss", c)}
                  />
                </View>
              </View>
            ))}
            {item.connections?.map((c) => (
              <View key={apiKeyConnectionLabel(c)} className="gap-2">
                <Text selectable className="text-sm text-foreground">
                  {apiKeyConnectionLabel(c, alone)}
                </Text>
                <Text className="text-sm text-foreground-muted">
                  {apiKeyRecipient(c, item.name, alone)}
                </Text>
                {c.kind !== "api" &&
                !c.fileTemplate &&
                c.kind !== "harness" &&
                c.kind !== "mcp" &&
                (c.delivery === "env" || c.delivery === "file") ? (
                  <RequestActionButton
                    label={c.delivery === "env" ? "Use private file during run" : "Use environment"}
                    tone="secondary"
                    disabled={busy}
                    onPress={() =>
                      void act("connect", { ...c, delivery: c.delivery === "env" ? "file" : "env" })
                    }
                  />
                ) : null}
                <RequestActionButton
                  label={"Disconnect " + c.tool}
                  tone="secondary"
                  disabled={busy}
                  onPress={() => void act("disconnect", c)}
                />
              </View>
            ))}
            {item.scope === "all" ? (
              <RequestActionButton
                label="Replace key"
                tone="secondary"
                disabled={busy}
                onPress={props.replace}
              />
            ) : null}
            <ApiKeyExpiryPicker value={expiresAt} onChange={setExpiresAt} disabled={busy} />
            <RequestActionButton
              label="Save expiry"
              tone="secondary"
              disabled={
                busy ||
                expiresAt === item.expiresAt ||
                (expiresAt !== null && expiresAt <= openedAt)
              }
              onPress={() => void act("update")}
            />
            <Text className="text-sm text-foreground-muted">{apiKeyRemovalNote(item)}</Text>
            {failed ? (
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {failed === "delete"
                  ? "Could not delete this key. Try again."
                  : "Could not update this key. Try again."}
              </Text>
            ) : null}
          </View>
          {/* A full-width row like every other action in Settings, not inset
              inside the editor's padding. */}
          <SettingsActionRow
            icon="trash"
            label="Delete key"
            tone="danger"
            disabled={busy}
            loading={busy}
            onPress={confirmDelete}
          />
        </>
      ) : null}
    </View>
  );
}
