import type { MessageId } from "@t3tools/contracts";

/** The message a schedule sends is named after the schedule and what made it run. */
export const SCHEDULE_MESSAGE_PREFIX = "scheduled-task-message:";

/**
 * Sent by a schedule's clock or webhook. The user's own "Schedule message" and "Run now" are not:
 * there somebody waits for the answer.
 */
export const isRepeatingScheduleMessage = (id: MessageId) =>
  id.startsWith(SCHEDULE_MESSAGE_PREFIX) && (id.endsWith(":scheduled") || id.includes(":webhook:"));

/** The same in SQL, for a message table named `alias`. */
export const repeatingScheduleMessageSql = (alias: string) =>
  `(${alias}.message_id LIKE '${SCHEDULE_MESSAGE_PREFIX}%' AND (${alias}.message_id LIKE '%:scheduled' OR instr(${alias}.message_id, ':webhook:') > 0))`;
