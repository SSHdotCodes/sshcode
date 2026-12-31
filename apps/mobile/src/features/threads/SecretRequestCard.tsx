import { ApiKeyExpiryPicker } from "./ApiKeyExpiryPicker";
import { useAtomValue } from "@effect/atom-react";
import type { ApiKeyScope } from "@t3tools/contracts";
import {
  apiKeySentTo,
  KEY_CHAT_ONLY_NOTE,
  savedKeyAction,
  savedKeyOffers,
  secretRequestApproval,
  secretRequestInputs,
  takesSavedKey,
  type AccessScope,
  secretRequestPrivacyNote,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  type SecretRequestItem,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Pressable, View, type ColorValue, type TextInputInstance } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestActionButton } from "./RequestActionButton";
import { AddThisPhone } from "../cloud/AddThisPhone";

/**
 * Feed card for a secret an agent asked the user for. The typed value lives
 * only in this component's state and the RPC payload: it is never logged,
 * alerted, or persisted, and the field clears once the answer is sent.
 */
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };
const PRIVATE_SYMBOL: AppSymbolName = { ios: "checkmark.shield", android: "lock" };

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_request") return null;
  const display = secretRequestDisplay(item, visibility);
  if (display.kind === "pending") {
    return (
      <PendingSecretRequestForm
        environmentId={props.environmentId}
        item={item}
        iconColor={props.iconColor}
      />
    );
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LOCK_SYMBOL
      : display.outcome === "saved"
        ? "checkmark"
        : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {item.label} · {display.label}
      </Text>
    </View>
  );
}

function SavedKeyOffers(props: {
  readonly offers: ReturnType<typeof savedKeyOffers>;
  readonly action: ReturnType<typeof savedKeyAction>;
  readonly disabled: boolean;
  readonly onUse: (keyId: string) => void;
}) {
  return (
    <View className="gap-1">
      <Text className="font-sans text-xs text-foreground-muted">Use a saved key</Text>
      {props.action.note ? (
        <Text className="font-sans text-xs text-foreground-muted">{props.action.note}</Text>
      ) : null}
      {props.offers.map((key) => (
        <Pressable
          key={key.id}
          accessibilityRole="button"
          accessibilityLabel={`${props.action.label} ${key.label}, ${key.detail}`}
          disabled={props.disabled}
          className="min-h-11 flex-row items-center gap-3 active:opacity-60 disabled:opacity-50"
          onPress={() => props.onUse(key.id)}
        >
          <View className="flex-1 gap-0.5">
            <Text className="font-t3-medium text-sm text-foreground">{key.label}</Text>
            <Text className="text-xs text-foreground-muted">{key.detail}</Text>
          </View>
          <Text className="text-sm text-foreground-muted">{props.action.label}</Text>
        </Pressable>
      ))}
      <Text className="font-sans text-xs text-foreground-muted">or paste one</Text>
    </View>
  );
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly iconColor: ColorValue;
}) {
  const { item } = props;
  const inputs = secretRequestInputs(item);
  // A credential in parts gets a small label over each of its stacked inputs.
  const inParts = item.fields !== undefined;
  const inputRefs = useRef<Array<TextInputInstance | null>>([]);
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  // Keys are saved and released only from an owner connection. A T3 Connect login gets owner
  // rights once this phone is added on the Mac, so it is offered that instead of a dead form.
  const access = useAtomValue(environmentSession.ownerAccessAtom(props.environmentId));
  const addPhone = access === "t3-connect";
  const permitted = useAtomValue(
    serverEnvironment.answerSecretRequest.permissionAtom(props.environmentId),
  );
  const allowed = permitted && !addPhone && access !== "not-owner";
  const [accessChoice, setChoice] = useState<{ card: string; scope: AccessScope } | null>(null);
  const accessScope = accessChoice?.card === item.id ? accessChoice.scope : "chat";
  const [openedAt] = useState(Date.now);
  // Names and expiries only, and only an owner connection is told them.
  const savedKeys = useEnvironmentQuery(
    allowed && takesSavedKey(item)
      ? serverEnvironment.apiKeys({
          environmentId: props.environmentId,
          input: { action: "list" },
        })
      : null,
  );
  const offers = savedKeyOffers(item, savedKeys.data ?? [], openedAt);
  const [revealed, setRevealed] = useState(false);
  const [scope, setScope] = useState<ApiKeyScope>(item.apiKey?.suggestedScope ?? "all");
  const [expiresAt, setExpiresAt] = useState<number | null>(
    () => item.apiKey?.suggestedExpiresAt ?? null,
  );
  const [values, setValues] = useState<ReadonlyArray<string>>(() => inputs.map(() => ""));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  const send = async (
    reply:
      | { readonly type: "save" }
      | { readonly type: "decline" }
      | { readonly type: "use-saved"; readonly keyId: string }
      | { readonly type: "approve-project"; readonly scope: AccessScope },
  ) => {
    const input = secretRequestAnswerInput(
      item,
      reply.type !== "save"
        ? reply
        : item.apiKey !== undefined
          ? { type: "save", values, scope, expiresAt }
          : { type: "save", values },
    );
    if (input === null || inFlight.current || !allowed) return;
    if (
      reply.type === "save" &&
      item.apiKey !== undefined &&
      expiresAt !== null &&
      expiresAt <= Date.now()
    ) {
      setError("Choose an expiry in the future, or Never.");
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      // The card switches to its answered row once the item updates.
      setValues(inputs.map(() => ""));
      setRevealed(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result)));
    }
  };

  const info = secretRequestApproval(item, accessScope);
  if (info) {
    const disabled = !allowed || submitting;
    const savedId = item.apiKey?.savedId;
    const approve = () =>
      void send(
        savedId === undefined
          ? { type: "approve-project", scope: accessScope }
          : { type: "use-saved", keyId: savedId },
      );
    const decline = () => void send({ type: "decline" });
    const choose = (scope: AccessScope) => setChoice({ card: item.id, scope });
    return (
      <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
        <Text className="font-t3-medium text-base text-foreground">{info.heading}</Text>
        {info.rows.map((row) => (
          <View key={row.id} className="gap-0.5">
            <Text className="font-t3-medium text-sm text-foreground">{row.label}</Text>
            <Text className="text-xs text-foreground-muted">{row.detail}</Text>
          </View>
        ))}
        {info.repo ? (
          <View accessibilityRole="radiogroup" className="gap-1">
            {(["chat", "repo"] as const).map((option) => (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ checked: option === accessScope, disabled }}
                disabled={disabled}
                className="min-h-11 flex-row items-center gap-2"
                onPress={() => choose(option)}
              >
                <View className="size-4 items-center justify-center rounded-full border border-foreground-muted">
                  {option === accessScope ? (
                    <View className="size-2 rounded-full bg-foreground" />
                  ) : null}
                </View>
                <Text className="flex-1 text-sm text-foreground">
                  {option === "chat" ? "This chat" : "All chats in this repo · " + info.repo?.name}
                </Text>
              </Pressable>
            ))}
            {accessScope === "repo"
              ? info.paths.map((path) => (
                  <Text className="text-xs text-foreground-muted" key={path}>
                    {path}
                  </Text>
                ))
              : null}
          </View>
        ) : null}
        {[info.summary, info.notice].map((text) =>
          text ? (
            <Text key={text} className="text-sm leading-5 text-foreground-muted">
              {text}
            </Text>
          ) : null,
        )}
        {error || (!allowed && !addPhone) ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error ?? "Use a direct owner connection."}
          </Text>
        ) : null}
        {addPhone ? (
          <AddThisPhone environmentId={props.environmentId} />
        ) : (
          <>
            <RequestActionButton
              label={submitting ? "Sending…" : info.confirm}
              disabled={disabled}
              onPress={approve}
            />
            <Pressable
              accessibilityRole="button"
              disabled={disabled}
              className="min-h-11 items-center justify-center"
              onPress={decline}
            >
              <Text className="text-sm text-foreground-muted">Decline</Text>
            </Pressable>
          </>
        )}
      </View>
    );
  }

  const sentTo = item.apiKey && apiKeySentTo(item.apiKey);
  const heading = (
    <View className="gap-1">
      <Text className="font-t3-bold text-base text-foreground">{item.label}</Text>
      {item.apiKey ? (
        <Text className="font-mono text-xs text-foreground-muted">{item.apiKey.name}</Text>
      ) : null}
      {sentTo ? <Text className="font-sans text-xs text-foreground-muted">{sentTo}</Text> : null}
      {item.reason.trim() ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">{item.reason}</Text>
      ) : null}
    </View>
  );
  if (addPhone) {
    return (
      <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
        {heading}
        <AddThisPhone environmentId={props.environmentId} />
      </View>
    );
  }
  // Same hierarchy as web: what is asked, why, the field, then the promise
  // about where the value goes.
  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      {heading}
      {offers.length > 0 ? (
        <SavedKeyOffers
          offers={offers}
          action={savedKeyAction(item)}
          disabled={submitting || !allowed}
          onUse={(keyId) => void send({ type: "use-saved", keyId })}
        />
      ) : null}
      {inputs.map((input, index) => {
        const last = index === inputs.length - 1;
        return (
          // oxlint-disable-next-line react/no-array-index-key -- A card's parts never reorder.
          <View key={index} className={inParts ? "gap-1.5" : undefined}>
            {inParts ? (
              <Text className="font-sans text-xs text-foreground-muted">{input.label}</Text>
            ) : null}
            <TextInput
              ref={(node) => {
                inputRefs.current[index] = node;
              }}
              accessibilityLabel={inParts ? input.label : item.label}
              placeholder={input.placeholder}
              value={values[index] ?? ""}
              onChangeText={(value) =>
                setValues((current) => current.map((old, at) => (at === index ? value : old)))
              }
              editable={!submitting && allowed}
              secureTextEntry={!revealed}
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              textContentType="none"
              importantForAutofill="no"
              spellCheck={false}
              // Return moves to the next part and keeps the keyboard up; the last one saves.
              returnKeyType={last ? "done" : "next"}
              submitBehavior={last ? "blurAndSubmit" : "submit"}
              onSubmitEditing={() =>
                last ? void send({ type: "save" }) : inputRefs.current[index + 1]?.focus()
              }
            />
          </View>
        );
      })}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={revealed ? "Hide key" : "Reveal key"}
        disabled={submitting || !allowed}
        className="min-h-[44px] items-center justify-center active:opacity-60"
        onPress={() => setRevealed(!revealed)}
      >
        <Text className="text-sm text-foreground-muted">{revealed ? "Hide key" : "Show key"}</Text>
      </Pressable>
      {item.apiKey ? (
        <View className="gap-3">
          <View className="flex-row gap-2">
            {(["chat", "all"] as const).map((choice) => (
              <Pressable
                key={choice}
                accessibilityRole="button"
                accessibilityState={{ selected: scope === choice }}
                disabled={submitting || !allowed}
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl border border-border px-3 active:opacity-60 disabled:opacity-50"
                onPress={() => setScope(choice)}
              >
                <Text
                  className={
                    scope === choice ? "font-t3-bold text-foreground" : "text-foreground-muted"
                  }
                >
                  {choice === "chat" ? "This chat only" : "All chats"}
                </Text>
              </Pressable>
            ))}
          </View>
          {scope === "chat" ? (
            <Text className="font-sans text-xs text-foreground-muted">{KEY_CHAT_ONLY_NOTE}</Text>
          ) : null}
          <ApiKeyExpiryPicker
            value={expiresAt}
            onChange={setExpiresAt}
            disabled={submitting || !allowed}
          />
        </View>
      ) : null}
      {error !== null || access === "not-owner" ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error ?? "Use a direct owner connection."}
        </Text>
      ) : null}
      <RequestActionButton
        label={submitting ? "Sending…" : "Save"}
        accessibilityState={{ busy: submitting }}
        disabled={
          submitting ||
          !allowed ||
          values.some((value) => value.trim().length === 0) ||
          (item.apiKey !== undefined && expiresAt !== null && expiresAt <= openedAt)
        }
        onPress={() => void send({ type: "save" })}
      />
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row items-center gap-1.5">
          <SymbolView
            name={PRIVATE_SYMBOL}
            size={13}
            tintColor={props.iconColor}
            type="monochrome"
          />
          <Text className="flex-1 font-sans text-xs text-foreground-muted">
            {item.apiKey?.syncSupported && scope === "all"
              ? "Syncs privately between Mac and Remote"
              : secretRequestPrivacyNote(item)}
          </Text>
        </View>
        {/* Quiet like the web card's: the field and Save are the action. */}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: submitting }}
          disabled={submitting || !allowed}
          hitSlop={8}
          className="min-h-[44px] min-w-[44px] items-center justify-center px-2 active:opacity-60 disabled:opacity-50"
          onPress={() => void send({ type: "decline" })}
        >
          <Text className="font-sans text-xs text-foreground-muted">Decline</Text>
        </Pressable>
      </View>
    </View>
  );
}
