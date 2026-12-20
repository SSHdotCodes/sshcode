/** The limit rings' logic, shared with the Mac sidebar's status dock. */
export * from "@t3tools/client-runtime/limits-glance";

import type { StatusRing } from "@t3tools/client-runtime/limits-glance";

export function ringAccount({ limits }: StatusRing) {
  const { tightest } = limits;
  // Combined rings have no member of their own. Never guess between logins.
  if (tightest.members.length !== 1 || limits.pool.accounts.length !== 1) return null;
  return {
    accountKey: tightest.members[0]!.account.key,
    windowId: tightest.id,
    windowKind: tightest.kind,
    environmentIds: null,
  };
}
export type RingAccount = NonNullable<ReturnType<typeof ringAccount>>;
