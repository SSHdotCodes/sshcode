import type { IpcRenderer } from "electron";

/** "Error invoking remote method 'desktop:x': SomeError: what happened", as Electron words it. */
const REMOTE_METHOD = /^Error invoking remote method '[^']*': /;
const ENGINE_ERROR = /^(?:TypeError|ReferenceError|RangeError|SyntaxError): /;
const ERROR_NAME = /^(?:[A-Za-z_$][\w$]*Error|Error|TimeoutException): /;

/**
 * The words of a failed call to the app's main process, without the channel and the error's type.
 * Windows show an error's message as it is.
 */
export function plainInvokeMessage(message: string): string {
  if (!REMOTE_METHOD.test(message)) return message;
  let text = message.replace(REMOTE_METHOD, "");
  if (text.startsWith("Error: No handler registered") || text.startsWith("No handler registered"))
    return "This SSHCode app cannot do that yet. Quit SSHCode and open it again.";
  if (ENGINE_ERROR.test(text))
    return "Something in SSHCode went wrong. Try again, or reload the window.";
  while (ERROR_NAME.test(text)) text = text.replace(ERROR_NAME, "");
  return text.trim() || "Something in SSHCode went wrong. Try again, or reload the window.";
}

/** The parts of `ipcRenderer` the preload uses, with calls that fail in words a person can read. */
export function plainIpcRenderer(
  ipc: IpcRenderer,
): Pick<IpcRenderer, "invoke" | "on" | "removeListener" | "send" | "sendSync"> {
  return {
    invoke: (channel, ...args) =>
      ipc.invoke(channel, ...args).catch((error: unknown) => {
        if (!(error instanceof Error)) throw error;
        const message = plainInvokeMessage(error.message);
        if (message === error.message) throw error;
        throw new Error(message);
      }),
    on: ipc.on.bind(ipc),
    removeListener: ipc.removeListener.bind(ipc),
    send: ipc.send.bind(ipc),
    sendSync: ipc.sendSync.bind(ipc),
  };
}
