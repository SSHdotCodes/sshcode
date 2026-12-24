import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  OwnerPhoneError,
  type EncryptedOnlyImpact,
  type EnvironmentId,
  type OwnerPhoneRecord,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useCallback, useState } from "react";

import type { EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";
import { formatSettingsTime } from "./settingsTime";

type OwnerPhonesEnvironment = Pick<EnvironmentPresentation, "environmentId" | "label"> & {
  readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
};

/**
 * Your phone with full owner rights from anywhere, per connected computer. Adding one
 * shows a one-time code to type on the phone.
 */
export function OwnerPhonesSections({
  primaryEnvironment,
  savedEnvironments,
}: {
  readonly primaryEnvironment: OwnerPhonesEnvironment | null;
  readonly savedEnvironments: ReadonlyArray<OwnerPhonesEnvironment>;
}) {
  const environments = [...(primaryEnvironment ? [primaryEnvironment] : []), ...savedEnvironments];
  return environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => (
      <OwnerPhonesSection
        key={environment.environmentId}
        environmentId={environment.environmentId}
        label={environment.label}
      />
    ));
}

const LOAD_ERROR_MESSAGE = "Couldn't load your phones.";
const isAuthorizationFailure = Schema.is(EnvironmentAuthorizationError);
const isOwnerPhoneFailure = Schema.is(OwnerPhoneError);
const failureMessage = (cause: unknown) => (cause instanceof Error ? cause.message : "Try again.");

const plural = (count: number, singular: string, pluralWord: string) =>
  `${count} ${count === 1 ? singular : pluralWord}`;

export function formatEncryptedOnlyImpactItems(impact: EncryptedOnlyImpact): ReadonlyArray<string> {
  const items: string[] = [];
  if (impact.otherSessions > 0) {
    items.push(`${plural(impact.otherSessions, "browser", "browsers")} will be signed out`);
  }
  if (impact.pairingLinks > 0) {
    items.push(`${plural(impact.pairingLinks, "pairing link", "pairing links")} will stop`);
  }
  if (impact.guestLinks > 0) {
    items.push(`${plural(impact.guestLinks, "guest link", "guest links")} will stop`);
  }
  if (impact.remoteLinks > 0) {
    items.push(`${plural(impact.remoteLinks, "linked chat", "linked chats")} will stop`);
  }
  if (impact.unsignedWebhooks > 0) {
    items.push(
      `${plural(impact.unsignedWebhooks, "unsigned webhook", "unsigned webhooks")} will stop`,
    );
  }
  if (impact.outsideAgents) {
    items.push("Outside agents will stop");
  }
  if (impact.cloudSessions > 0) {
    items.push(`${plural(impact.cloudSessions, "cloud session", "cloud sessions")} will stop`);
  }
  return items;
}

export function OwnerPhonesSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const query = useEnvironmentQuery(
    canReadAccess ? serverEnvironment.ownerPhones({ environmentId, input: {} }) : null,
  );
  const encryptedOnlyQuery = useEnvironmentQuery(
    canReadAccess ? serverEnvironment.encryptedOnly({ environmentId, input: {} }) : null,
  );
  const canChange = useAtomValue(serverEnvironment.removeOwnerPhone.permissionAtom(environmentId));
  const canChangeEncryptedOnly = useAtomValue(
    serverEnvironment.setEncryptedOnly.permissionAtom(environmentId),
  );
  const startPairing = useAtomCommand(serverEnvironment.startOwnerPhonePairing, {
    reportFailure: false,
  });
  const removePhone = useAtomCommand(serverEnvironment.removeOwnerPhone, { reportFailure: false });
  const setEncryptedOnly = useAtomCommand(serverEnvironment.setEncryptedOnly, {
    reportFailure: false,
  });
  const [removing, setRemoving] = useState<OwnerPhoneRecord | null>(null);
  const [confirmTurnOn, setConfirmTurnOn] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [busy, setBusy] = useState(false);

  const phones = query.data?.phones ?? [];
  const pairing = query.data?.pairing;
  const managedByMac = query.data?.managedByMac === true;
  const existingPhone = phones[0];
  const encryptedOnly = encryptedOnlyQuery.data;
  const showEncryptedOnlyRow =
    encryptedOnly !== null && encryptedOnly.available && encryptedOnly.canManage;

  const showCode = useCallback(async () => {
    if (busy || !canChange) return;
    setBusy(true);
    const result = await startPairing({ environmentId, input: {} });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not make a code",
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
    query.refresh();
  }, [busy, canChange, environmentId, query, startPairing]);

  const confirmRemove = useCallback(async () => {
    if (removing === null || busy || !canChange) return;
    setBusy(true);
    const result = await removePhone({ environmentId, input: { id: removing.id } });
    setBusy(false);
    if (result._tag === "Failure" ? !isAtomCommandInterrupted(result) : !result.value.removed) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not remove phone",
          description:
            result._tag === "Failure"
              ? failureMessage(squashAtomCommandFailure(result))
              : "Try again.",
        }),
      );
    }
    setRemoving(null);
    query.refresh();
    encryptedOnlyQuery.refresh();
  }, [busy, canChange, encryptedOnlyQuery, environmentId, query, removePhone, removing]);

  const runEncryptedOnlyAction = useCallback(
    async (action: "on" | "off" | "reset") => {
      if (busy || !canChangeEncryptedOnly) return;
      setBusy(true);
      const result = await setEncryptedOnly({ environmentId, input: { action } });
      setBusy(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const title =
          action === "on"
            ? "Could not turn on encrypted-only connections"
            : action === "off"
              ? "Could not turn off encrypted-only connections"
              : "Could not reset encryption keys";
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title,
            description: failureMessage(squashAtomCommandFailure(result)),
          }),
        );
      } else {
        setConfirmTurnOn(false);
        setConfirmReset(false);
      }
      encryptedOnlyQuery.refresh();
      if (action === "reset") {
        query.refresh();
      }
    },
    [busy, canChangeEncryptedOnly, encryptedOnlyQuery, environmentId, query, setEncryptedOnly],
  );

  const handleEncryptedOnlyCheckedChange = useCallback(
    (checked: boolean) => {
      if (busy || !canChangeEncryptedOnly || !encryptedOnly) return;
      if (checked) {
        if (!encryptedOnly.canEnable) return;
        encryptedOnlyQuery.refresh();
        setConfirmTurnOn(true);
      } else {
        void runEncryptedOnlyAction("off");
      }
    },
    [busy, canChangeEncryptedOnly, encryptedOnly, encryptedOnlyQuery, runEncryptedOnlyAction],
  );

  const lacksAccess =
    !canReadAccess || isAuthorizationFailure(query.failure) || isOwnerPhoneFailure(query.failure);
  const hasLoadError = !lacksAccess && query.error !== null;

  // Hidden while loading, or where this connection can't manage phones (a phone, or any non-direct one).
  if (lacksAccess || (query.data === null && !hasLoadError)) return null;

  const impactItems = encryptedOnly ? formatEncryptedOnlyImpactItems(encryptedOnly.impact) : [];
  const encryptedOnlyDescription =
    encryptedOnly === null
      ? ""
      : encryptedOnly.state === "locked"
        ? "This computer can't read its encryption keys, so it refuses connections from away."
        : encryptedOnly.state === "on"
          ? "On. Your phone keeps working. Unencrypted connections through T3's relay are refused."
          : encryptedOnly.canEnable
            ? "Turn on to refuse anyone who reaches this computer through T3's relay without your phone's encryption."
            : "Open this computer on your phone once, then you can turn this on.";

  return (
    <>
      <SettingsSection title={`Your phones · ${label}`}>
        {hasLoadError ? (
          <div className={ITEM_ROW_CLASSNAME}>
            <p role="alert" className="text-xs text-destructive">
              {LOAD_ERROR_MESSAGE}
            </p>
          </div>
        ) : null}
        {query.data !== null ? (
          <>
            <div className={ITEM_ROW_CLASSNAME}>
              <div className={ITEM_ROW_INNER_CLASSNAME}>
                <div className="min-w-0 flex-1 space-y-1">
                  {managedByMac ? (
                    <p className="text-xs text-muted-foreground">
                      {label} gets your phone from your Mac. Add or remove it there.
                    </p>
                  ) : pairing ? (
                    <>
                      <h3 className="font-mono text-base font-medium tracking-wider text-foreground">
                        {pairing.code}
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        Type this on your phone, in the card that asks for full access. Works once,
                        until {formatSettingsTime(pairing.expiresAt)}.
                      </p>
                      {existingPhone ? (
                        <p className="text-xs text-muted-foreground">
                          This replaces {existingPhone.label}.
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <h3 className="text-sm font-medium text-foreground">
                        {existingPhone ? "Replace phone" : "Add a phone"}
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        {existingPhone
                          ? `This replaces ${existingPhone.label}.`
                          : `Gives your phone full owner rights on ${label} from anywhere: saved keys, settings, and everything else.`}
                      </p>
                    </>
                  )}
                </div>
                {managedByMac ? null : (
                  <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                    <Button
                      size="xs"
                      variant={pairing ? "outline" : "default"}
                      disabled={!canChange || busy}
                      onClick={() => void showCode()}
                    >
                      {pairing ? "New code" : "Show code"}
                    </Button>
                  </div>
                )}
              </div>
            </div>
            {phones.map((phone) => (
              <div key={phone.id} className={ITEM_ROW_CLASSNAME}>
                <div className={ITEM_ROW_INNER_CLASSNAME}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <h3 className="text-sm font-medium text-foreground">{phone.label}</h3>
                    <p className="text-xs text-muted-foreground">
                      Full access from anywhere
                      {phone.trustedAt ? ` · added ${formatSettingsTime(phone.trustedAt)}` : ""}
                    </p>
                  </div>
                  {managedByMac ? null : (
                    <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={!canChange || busy}
                        onClick={() => setRemoving(phone)}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {showEncryptedOnlyRow ? (
              <div className={ITEM_ROW_CLASSNAME}>
                <div className={ITEM_ROW_INNER_CLASSNAME}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <h3 className="text-sm font-medium text-foreground">
                      Only allow encrypted connections from away
                    </h3>
                    <p className="text-xs text-muted-foreground">{encryptedOnlyDescription}</p>
                  </div>
                  <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                    {encryptedOnly.state === "locked" ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canChangeEncryptedOnly || busy}
                        onClick={() => setConfirmReset(true)}
                      >
                        Reset…
                      </Button>
                    ) : (
                      <Switch
                        aria-label="Only allow encrypted connections from away"
                        checked={encryptedOnly.state === "on"}
                        disabled={
                          !canChangeEncryptedOnly ||
                          busy ||
                          (encryptedOnly.state === "off" && !encryptedOnly.canEnable)
                        }
                        onCheckedChange={handleEncryptedOnlyCheckedChange}
                      />
                    )}
                  </div>
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </SettingsSection>
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (busy) return;
          if (!open) setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its connections end now. It still works, but saved keys and other owner actions need
              it added again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              Cancel
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy || !canChange}
              onClick={() => void confirmRemove()}
            >
              {busy ? "Removing…" : "Remove"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={confirmTurnOn}
        onOpenChange={(open) => {
          if (busy) return;
          if (!open) setConfirmTurnOn(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Only allow encrypted connections to {label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Your phone keeps working.
              {impactItems.length === 0
                ? ` Nothing else on ${label} will be interrupted right now.`
                : ""}
            </AlertDialogDescription>
            {impactItems.length > 0 ? (
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                {impactItems.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              Cancel
            </AlertDialogClose>
            <Button
              variant="default"
              disabled={busy || !canChangeEncryptedOnly}
              onClick={() => void runEncryptedOnlyAction("on")}
            >
              {busy ? "Turning on…" : "Turn on"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={confirmReset}
        onOpenChange={(open) => {
          if (busy) return;
          if (!open) setConfirmReset(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset encryption keys on {label}?</AlertDialogTitle>
            <AlertDialogDescription>
              This makes new encryption keys for {label}, turns off encrypted-only connections, and
              signs out other remote connections. You will need to add your phone again before
              turning this back on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              Cancel
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy || !canChangeEncryptedOnly}
              onClick={() => void runEncryptedOnlyAction("reset")}
            >
              {busy ? "Resetting…" : "Reset"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
