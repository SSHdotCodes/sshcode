/**
 * Selects a field's whole text and shows its start, as a rename does on a Mac. `select()` alone
 * scrolls a long name to its end, so nobody could read what they are about to change.
 */
export function selectFromStart(field: HTMLInputElement): void {
  field.select();
  field.scrollLeft = 0;
}
