/**
 * The year Wrapped tells about on this day of the person's own calendar, and whether the app
 * offers it by itself: from December 1 to January 31. In January it is still last year's.
 */
export function wrappedSeason(today: Date): { readonly year: number; readonly open: boolean } {
  const month = today.getMonth();
  return {
    year: month === 0 ? today.getFullYear() - 1 : today.getFullYear(),
    open: month === 11 || month === 0,
  };
}
