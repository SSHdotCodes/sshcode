/** A plan ending and a low balance share the same billing error, even on older computers. */
export function expiredPlanNotice(message: string) {
  return /\b(?:plan|package|subscription|membership) (?:has |is )?(?:expired|ended)\b/iu.test(
    message,
  )
    ? "This plan has ended. Renew it or switch accounts."
    : null;
}
