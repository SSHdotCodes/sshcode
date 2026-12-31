import { usePrivateComputers, usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  formatE2eDeviceSubline,
  type E2eDeviceRecord,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { memo, useCallback, useState } from "react";

import { useKeptWhileClosing } from "~/hooks/useKeptWhileClosing";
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
import { ConnectionListError } from "./ConnectionListError";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";
import { formatSettingsTime } from "./settingsTime";

const LOAD_ERROR_MESSAGE = "Couldn't load encrypted devices.";
const REMOVE_CONFIRM_DESCRIPTION =
  "It can't connect with encryption anymore. To use it again, pair it again.";
const isAuthorizationFailure = Schema.is(EnvironmentAuthorizationError);

const EncryptedDeviceListRow = memo(function EncryptedDeviceListRow({
  device,
  canRemove,
  isRemoving,
  onRequestRemove,
}: {
  readonly device: E2eDeviceRecord;
  readonly canRemove: boolean;
  readonly isRemoving: boolean;
  readonly onRequestRemove: (device: E2eDeviceRecord) => void;
}) {
  const privateLabel = usePrivacyLabel();
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 className="text-sm font-medium text-foreground">
              {privateLabel("Computer", device.id, device.label)}
            </h3>
            {device.current ? (
              <span className="text-3xs text-muted-foreground rounded-md border border-border/50 bg-muted/50 px-1 py-0.5">
                This device
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {formatE2eDeviceSubline(device, formatSettingsTime)}
          </p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {!device.current ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canRemove || isRemoving}
              onClick={() => onRequestRemove(device)}
            >
              {isRemoving ? "Removing…" : "Remove"}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

type EncryptedDevicesEnvironment = Pick<EnvironmentPresentation, "environmentId" | "label"> & {
  readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
};

/**
 * One section per connected computer, this machine first, then saved ones in
 * the order they were added. Each hides itself when its connection can't read
 * access.
 */
export function EncryptedDevicesSections({
  primaryEnvironment,
  savedEnvironments,
}: {
  readonly primaryEnvironment: EncryptedDevicesEnvironment | null;
  readonly savedEnvironments: ReadonlyArray<EncryptedDevicesEnvironment>;
}) {
  const environments = usePrivateComputers([
    ...(primaryEnvironment ? [primaryEnvironment] : []),
    ...savedEnvironments,
  ]);
  return environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => (
      <EncryptedDevicesSection
        key={environment.environmentId}
        environmentId={environment.environmentId}
        label={environment.label}
      />
    ));
}

function EncryptedDevicesSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const e2eDevicesQuery = useEnvironmentQuery(
    canReadAccess ? serverEnvironment.e2eDevices({ environmentId, input: {} }) : null,
  );
  const canRemove = useAtomValue(serverEnvironment.removeE2eDevice.permissionAtom(environmentId));
  const removeDevice = useAtomCommand(serverEnvironment.removeE2eDevice, {
    reportFailure: false,
  });
  const [pendingRemoveDevice, setPendingRemoveDevice] = useState<E2eDeviceRecord | null>(null);
  const privateLabel = usePrivacyLabel();
  const shownDevice = useKeptWhileClosing(pendingRemoveDevice !== null, pendingRemoveDevice);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);

  const lacksAccess = !canReadAccess || isAuthorizationFailure(e2eDevicesQuery.failure);
  const hasLoadError = !lacksAccess && e2eDevicesQuery.error !== null;
  const devices = e2eDevicesQuery.data?.devices ?? [];
  const isRemovingPending =
    pendingRemoveDevice !== null && removingDeviceId === pendingRemoveDevice.id;

  const handleConfirmRemove = useCallback(async () => {
    if (pendingRemoveDevice === null || removingDeviceId !== null || !canRemove) return;
    const target = pendingRemoveDevice;
    setRemovingDeviceId(target.id);
    const result = await removeDevice({
      environmentId,
      input: { id: target.id },
    });
    setRemovingDeviceId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not remove device",
            description: cause instanceof Error ? cause.message : "Try again.",
            data: { whenNamesHidden: { description: "Error details hidden." } },
          }),
        );
      }
      return;
    }
    setPendingRemoveDevice(null);
    e2eDevicesQuery.refresh();
  }, [
    canRemove,
    e2eDevicesQuery,
    environmentId,
    pendingRemoveDevice,
    removeDevice,
    removingDeviceId,
  ]);

  if (lacksAccess || (devices.length === 0 && !hasLoadError)) return null;

  return (
    <>
      <SettingsSection title={`Encrypted devices · ${label}`}>
        {hasLoadError ? (
          <ConnectionListError
            title={LOAD_ERROR_MESSAGE}
            detail={e2eDevicesQuery.data === null ? null : "Showing the last list"}
            pending={e2eDevicesQuery.isPending}
            onRetry={e2eDevicesQuery.refresh}
          />
        ) : null}
        {devices.map((device) => (
          <EncryptedDeviceListRow
            key={device.id}
            device={device}
            canRemove={canRemove}
            isRemoving={removingDeviceId === device.id}
            onRequestRemove={setPendingRemoveDevice}
          />
        ))}
      </SettingsSection>
      <AlertDialog
        open={pendingRemoveDevice !== null}
        onOpenChange={(open) => {
          if (isRemovingPending) return;
          if (!open) setPendingRemoveDevice(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {shownDevice && privateLabel("Computer", shownDevice.id, shownDevice.label)}?
            </AlertDialogTitle>
            <AlertDialogDescription>{REMOVE_CONFIRM_DESCRIPTION}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isRemovingPending}
              render={<Button variant="outline" disabled={isRemovingPending} />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={isRemovingPending || !canRemove}
              onClick={() => void handleConfirmRemove()}
            >
              {isRemovingPending ? "Removing…" : "Remove"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
