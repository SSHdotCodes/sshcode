import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { ApiKeyExpiryPicker } from "./ApiKeyExpiryPicker";
import { useAtomValue } from "@effect/atom-react";
import type { ApiKeyScope } from "@t3tools/contracts";
import {
  apiKeySentTo,
  KEY_CHAT_ONLY_NOTE,
  savedKeyAction,
  savedKeyOffers,
  secretRequestApproval,
  SECRET_REQUEST_OWNER_HINT,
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
import { CheckIcon, LockIcon, MinusIcon, ShieldCheckIcon } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ConnectDetails } from "./ConnectDetails";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useSecretRequestCardRef } from "./secretRequestView";
import { WorkLogRow } from "./WorkLog";

/**
 * Inline card for a secret an agent asked the user for. The typed value lives
 * only in this component's state and the RPC payload: it is never logged,
 * toasted, or persisted, and the field clears once the answer is sent.
 */
export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const display = secretRequestDisplay(item, props.visibility);
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "saved"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
    );
  }
  return <SeenSecretRequestForm environmentId={props.environmentId} item={item} />;
}

/** Tells the message box whether the card is in sight. */
function SeenSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  return (
    <div ref={useSecretRequestCardRef(props.item.id)}>
      <PendingSecretRequestForm {...props} />
    </div>
  );
}

function SavedKeyOffers(props: {
  readonly offers: ReturnType<typeof savedKeyOffers>;
  readonly action: ReturnType<typeof savedKeyAction>;
  readonly disabled: boolean;
  readonly onUse: (keyId: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="text-xs text-muted-foreground">Use a saved key</p>
      {props.action.note ? (
        <p className="text-xs text-muted-foreground">{props.action.note}</p>
      ) : null}
      <div className="divide-y divide-border/60">
        {props.offers.map((key) => (
          <div key={key.id} className="flex min-w-0 items-center gap-3 py-1.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 text-sm">
              <span className="wrap-anywhere">{key.label}</span>
              <span className="wrap-anywhere text-xs text-muted-foreground">{key.detail}</span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              aria-label={`${props.action.label} ${key.label}`}
              disabled={props.disabled}
              onClick={() => props.onUse(key.id)}
            >
              {props.action.label}
            </Button>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">or paste one</p>
    </div>
  );
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const inputs = secretRequestInputs(item);
  // A credential in parts gets a small label over each of its stacked inputs.
  const inParts = item.fields !== undefined;
  const inputId = useId();
  const fieldId = (index: number) => `${inputId}-${index}`;
  const errorId = useId();
  const privacyId = useId();
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  // Keys are saved and released only from an owner connection: T3 Connect without owner rights,
  // or a connection the server says is not the owner, is sent to the Mac instead.
  const access = useAtomValue(environmentSession.ownerAccessAtom(props.environmentId));
  const remote = access === "t3-connect" || access === "not-owner";
  const permitted = useAtomValue(
    serverEnvironment.answerSecretRequest.permissionAtom(props.environmentId),
  );
  const allowed = permitted && !remote;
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
  // Enter then a click can both run before a re-render; this guard is synchronous.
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

  const privateLabel = usePrivacyLabel();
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
      <section
        aria-labelledby={inputId}
        className="my-3 max-w-xl space-y-3 rounded-xl border border-border bg-card/60 p-4"
      >
        <h3 className="text-sm font-medium" id={inputId}>
          {info.heading}
        </h3>
        {info.folded ? (
          <>
            <p className="wrap-anywhere text-sm text-muted-foreground">{info.summary}</p>
            <ConnectDetails rows={info.rows} />
          </>
        ) : (
          <div className="divide-y divide-border/60">
            {info.rows.map((row) => (
              <div
                key={row.id}
                className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5 text-sm"
              >
                <span>{row.label}</span>
                <span className="wrap-anywhere text-xs text-muted-foreground">{row.detail}</span>
              </div>
            ))}
          </div>
        )}
        {info.repo ? (
          <fieldset className="space-y-1.5 text-sm" disabled={disabled}>
            <legend className="sr-only">Where these keys may be used</legend>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name={inputId}
                checked={accessScope === "chat"}
                onChange={() => choose("chat")}
              />
              This chat
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name={inputId}
                checked={accessScope === "repo"}
                onChange={() => choose("repo")}
              />
              All chats in this repo · {privateLabel("Project", info.repo.root, info.repo.name)}
            </label>
            {accessScope === "repo"
              ? info.paths.map((path) => (
                  <p key={path} className="ml-5 wrap-anywhere text-xs text-muted-foreground">
                    {privateLabel("Folder", path, path)}
                  </p>
                ))
              : null}
          </fieldset>
        ) : null}
        <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
          {info.folded ? null : <p>{info.summary}</p>}
          {info.notice ? <p>{info.notice}</p> : null}
        </div>
        {error || !allowed ? (
          <p
            role="alert"
            className={cn("text-xs", error ? "text-destructive" : "text-warning-foreground")}
          >
            {error ??
              (remote
                ? `Approve this on the computer running SSHCode: ${access === "not-owner" ? "this window isn’t signed in as its owner" : "keys need a direct connection, which this window doesn’t have right now"}. The card stays open.`
                : SECRET_REQUEST_OWNER_HINT)}
          </p>
        ) : null}
        {remote ? null : (
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={decline} disabled={disabled}>
              {info.decline}
            </Button>
            <Button type="button" size="sm" onClick={approve} disabled={disabled}>
              {submitting ? "Sending…" : info.confirm}
            </Button>
          </div>
        )}
      </section>
    );
  }

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send({ type: "save" });
  };

  const field = (index: number) => (
    <Input
      id={fieldId(index)}
      type={revealed ? "text" : "password"}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      // Password managers otherwise offer to save or fill this field.
      data-1p-ignore
      data-lpignore="true"
      data-bwignore
      placeholder={inputs[index]!.placeholder}
      value={values[index] ?? ""}
      disabled={submitting || !allowed}
      // A saved key that failed says nothing about an empty box.
      aria-invalid={(error !== null && values[index] !== "") || undefined}
      aria-describedby={error !== null ? `${privacyId} ${errorId}` : privacyId}
      onChange={(event) => {
        const value = event.currentTarget.value;
        setValues((current) => current.map((old, at) => (at === index ? value : old)));
      }}
      onKeyDown={(event) => {
        // Enter moves to the next part; the last one saves.
        if (event.key !== "Enter" || index === inputs.length - 1) return;
        event.preventDefault();
        document.getElementById(fieldId(index + 1))?.focus();
      }}
    />
  );
  const revealButton = (
    <Button
      type="button"
      variant="ghost-muted"
      disabled={submitting || !allowed}
      aria-label={revealed ? "Hide key" : "Reveal key"}
      aria-pressed={revealed}
      onClick={() => setRevealed(!revealed)}
    >
      {revealed ? "Hide" : "Show"}
    </Button>
  );
  const saveButton = (
    <Button
      type="submit"
      disabled={
        submitting ||
        !allowed ||
        values.some((value) => value.trim().length === 0) ||
        (item.apiKey !== undefined && expiresAt !== null && expiresAt <= openedAt)
      }
    >
      Save
    </Button>
  );

  const sentTo = item.apiKey && apiKeySentTo(item.apiKey);
  if (remote) {
    return (
      <section
        data-v2-item-type={item.type}
        className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
      >
        <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
          <p className="text-sm font-medium text-foreground">{item.label}</p>
          {item.apiKey ? (
            <p className="font-mono text-xs text-muted-foreground">{item.apiKey.name}</p>
          ) : null}
          {item.reason.trim() ? (
            <p className="text-sm text-muted-foreground">{item.reason}</p>
          ) : null}
        </div>
        <p role="alert" className="text-xs text-warning-foreground">
          Save this on the computer running SSHCode.{" "}
          {access === "not-owner"
            ? "This window isn’t signed in as its owner."
            : "Keys are saved only from a direct connection."}
        </p>
      </section>
    );
  }
  // Same hierarchy as a chat card: what is asked, why, the field, then the
  // promise about where the value goes.
  return (
    <form
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
      onSubmit={onSubmit}
      autoComplete="off"
      // A click anywhere on the card targets its first empty field, so a paste
      // that follows lands here rather than with the composer.
      onPointerDown={(event) => {
        if (!(event.target instanceof HTMLElement)) return;
        if (event.target.closest("input, button, a, select")) return;
        const empty = values.findIndex((value) => value.trim().length === 0);
        document.getElementById(fieldId(Math.max(empty, 0)))?.focus();
      }}
    >
      <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
        {inParts ? (
          <p className="text-sm font-medium text-foreground">{item.label}</p>
        ) : (
          <label htmlFor={fieldId(0)} className="text-sm font-medium text-foreground">
            {item.label}
          </label>
        )}
        {item.apiKey ? (
          <p className="font-mono text-xs text-muted-foreground">{item.apiKey.name}</p>
        ) : null}
        {sentTo ? <p className="text-xs text-muted-foreground">{sentTo}</p> : null}
        {item.reason.trim() ? <p className="text-sm text-muted-foreground">{item.reason}</p> : null}
      </div>
      {offers.length > 0 ? (
        <SavedKeyOffers
          offers={offers}
          action={savedKeyAction(item)}
          disabled={submitting || !allowed}
          onUse={(keyId) => void send({ type: "use-saved", keyId })}
        />
      ) : null}
      {inParts ? (
        <>
          <div className="flex min-w-0 flex-col gap-3">
            {inputs.map((input, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- A card's parts never reorder.
              <div key={index} className="flex min-w-0 flex-col gap-1.5">
                <label
                  htmlFor={fieldId(index)}
                  className="text-xs text-muted-foreground wrap-anywhere"
                >
                  {input.label}
                </label>
                {field(index)}
              </div>
            ))}
          </div>
          <div className="flex min-w-0 items-center justify-end gap-2">
            {revealButton}
            {saveButton}
          </div>
        </>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <div className="min-w-0 flex-1">{field(0)}</div>
          {revealButton}
          {saveButton}
        </div>
      )}
      {item.apiKey ? (
        <div className="flex flex-col gap-3">
          <ToggleGroup
            aria-label="API key scope"
            value={[scope]}
            disabled={submitting || !allowed}
            onValueChange={([next]) => {
              if (next === "chat" || next === "all") setScope(next);
            }}
          >
            <Toggle value="chat">This chat only</Toggle>
            <Toggle value="all">All chats</Toggle>
          </ToggleGroup>
          {scope === "chat" ? (
            <p className="text-xs text-muted-foreground">{KEY_CHAT_ONLY_NOTE}</p>
          ) : null}
          <ApiKeyExpiryPicker
            value={expiresAt}
            onChange={setExpiresAt}
            disabled={submitting || !allowed}
          />
        </div>
      ) : null}
      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p
          id={privacyId}
          className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
          {item.apiKey?.syncSupported && scope === "all"
            ? "Syncs privately between Mac and Remote"
            : secretRequestPrivacyNote(item)}
        </p>
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          disabled={submitting || !allowed}
          onClick={() => void send({ type: "decline" })}
        >
          Decline
        </Button>
      </div>
    </form>
  );
}
