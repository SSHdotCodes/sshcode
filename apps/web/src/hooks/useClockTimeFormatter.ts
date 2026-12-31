import { clockTimeCallback } from "../timestampFormat";
import { useClientSettings } from "./useSettings";

/** Wall-clock times in the format chosen in Settings, stable while that choice is unchanged. */
export function useClockTimeFormatter() {
  return clockTimeCallback(useClientSettings((settings) => settings.timestampFormat));
}
