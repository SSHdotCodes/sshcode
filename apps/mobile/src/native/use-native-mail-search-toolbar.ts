import { sheetSearchPlacement, usesMailSearchToolbar } from "../lib/reserved-regions";
import { useNativeLayoutMetrics } from "./native-layout-metrics";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "./native-glass";

/** Folded phones keep search in the bottom toolbar; expanded Duo panes use the side bar. */
export function useNativeMailSearchToolbar() {
  return usesMailSearchToolbar(NATIVE_LIQUID_GLASS_SUPPORTED, useNativeLayoutMetrics());
}

/** Where a sheet with a primary header action puts search; see `sheetSearchPlacement`. */
export function useNativeSheetSearchPlacement() {
  return sheetSearchPlacement(NATIVE_LIQUID_GLASS_SUPPORTED, useNativeLayoutMetrics());
}
