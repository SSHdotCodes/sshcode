/** Programs that hold one key per maker instead of one sign-in for everything they run. */
const KEY_PER_MAKER_DRIVERS: ReadonlySet<string> = new Set(["opencode", "pi"]);

/** Whether a failure of this program may be about one maker's key only. */
export const hasKeyPerMaker = (driver: string | undefined): boolean =>
  driver !== undefined && KEY_PER_MAKER_DRIVERS.has(driver);

/** The maker whose key runs this model, as its id names it before the first "/". */
export function makerOf(driver: string | undefined, model: string): string | undefined {
  const end = hasKeyPerMaker(driver) ? model.indexOf("/") : -1;
  return end > 0 ? model.slice(0, end) : undefined;
}
