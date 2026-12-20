import { useAtomValue } from "@effect/atom-react";
import { AuthAccessReadScope, type EnvironmentId, type OwnerPhoneRecord } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";
import { formatSettingsTime } from "./settingsTime";

type OwnerPhonesEnvironment = Pick<EnvironmentPresentation, "environmentId" | "label"> & {
  readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
};

/**
 * Your phones with full owner rights from anywhere, per connected computer. Adding one
 * shows a one-time code to type on the phone; only the Mac can add or remove phones.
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

const failureMessage = (cause: unknown) => (cause instanceof Error ? cause.message : "Try again.");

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
  const canChange = useAtomValue(serverEnvironment.removeOwnerPhone.permissionAtom(environmentId));
  const startPairing = useAtomCommand(serverEnvironment.startOwnerPhonePairing, {
    reportFailure: false,
  });
  const removePhone = useAtomCommand(serverEnvironment.removeOwnerPhone, { reportFailure: false });
  const [removing, setRemoving] = useState<OwnerPhoneRecord | null>(null);
  const [busy, setBusy] = useState(false);

  const phones = query.data?.phones ?? [];
  const pairing = query.data?.pairing;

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
  }, [busy, canChange, environmentId, query, removePhone, removing]);

  // Hidden where this connection can't manage phones (a phone, or any non-direct one).
  if (!canReadAccess || query.failure !== null || query.data === undefined) return null;

  return (
    <>
      <SettingsSection title={`Your phones · ${label}`}>
        <div className={ITEM_ROW_CLASSNAME}>
          <div className={ITEM_ROW_INNER_CLASSNAME}>
            <div className="min-w-0 flex-1 space-y-1">
              {pairing ? (
                <>
                  <h3 className="font-mono text-base font-medium tracking-wider text-foreground">
                    {pairing.code}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Type this on your phone, in the card that asks for full access. Works once,
                    until {formatSettingsTime(pairing.expiresAt)}.
                  </p>
                </>
              ) : (
                <>
                  <h3 className="text-sm font-medium text-foreground">Add a phone</h3>
                  <p className="text-xs text-muted-foreground">
                    Gives your phone full owner rights on {label} from anywhere: saved keys and
                    everything else.
                  </p>
                </>
              )}
            </div>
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
            </div>
          </div>
        ))}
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
    </>
  );
}
