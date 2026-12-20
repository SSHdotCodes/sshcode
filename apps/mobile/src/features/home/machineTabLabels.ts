const defaultMacName =
  /^(?:.+[’']s\s+)?(?:MacBook(?: Pro| Air)?|Mac (?:mini|Pro|Studio)|iMac(?: Pro)?)$/iu;

/** Shorten only an unambiguous system name in the narrow filter row. A
 * second Mac, including one outside the filter, needs its full identity. */
export function compactMachineLabel(label: string, catalog: ReadonlyMap<string, string>) {
  if (!defaultMacName.test(label)) return label;
  for (const other of catalog.values()) {
    if (other !== label && /\b(?:i?mac|macbook)\b/iu.test(other)) return label;
  }
  return "Mac";
}
