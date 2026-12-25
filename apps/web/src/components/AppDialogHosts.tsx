import { ConfirmDialogHost } from "./ConfirmDialogHost";
import {
  BotDialogsHost,
  BroadcastDialogHost,
  CustomSnoozeDialogHost,
  UseInAnotherAppDialogHost,
} from "./LazyRootDialogs";

/**
 * The dialogs a chat, its menus and Cmd-K ask for through a store. The main window and a chat's
 * own window both show this list: a dialog without a host does nothing when it is asked for.
 */
export function AppDialogHosts() {
  return (
    <>
      <ConfirmDialogHost />
      <CustomSnoozeDialogHost />
      <BotDialogsHost />
      <BroadcastDialogHost />
      <UseInAnotherAppDialogHost />
    </>
  );
}
