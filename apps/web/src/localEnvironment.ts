// Changing localEnvironmentEnabled relaunches the desktop app, so the answer is
// constant for the lifetime of a preload bridge. Keying by the reader function
// keeps tests free to swap window.desktopBridge or stub the method.
const disabledByReader = new WeakMap<() => boolean, boolean>();

/**
 * True when the desktop app runs without its local server. The renderer then
 * has no primary environment: it skips primary auth and discovery and only
 * connects to saved remote environments. Always false in browsers and on
 * desktop builds predating the setting.
 */
export function isLocalEnvironmentDisabled(): boolean {
  const bridge = window.desktopBridge;
  const reader = bridge?.getLocalEnvironmentEnabled;
  if (!reader) return false;
  const cached = disabledByReader.get(reader);
  if (cached !== undefined) return cached;
  const disabled = reader.call(bridge) === false;
  disabledByReader.set(reader, disabled);
  return disabled;
}
