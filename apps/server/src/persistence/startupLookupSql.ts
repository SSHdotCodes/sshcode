// Migration 67 and ProjectionStore startup/shell/turn-start reads must use
// identical SQLite expressions so the planner matches the partial indexes.
// Keep these literals fixed for existing databases; a new expression needs a
// migration that rebuilds its index.
// Corrupt historical rows must not prevent an upgrade or a later repair.
const col = (alias: string | undefined, name: string) => (alias ? `${alias}.${name}` : name);

export const shellLiveChildSubagentSql = (alias?: string) => {
  const origin = col(alias, "origin");
  const childThreadId = col(alias, "child_thread_id");
  const status = col(alias, "status");
  const payload = col(alias, "payload_json");
  return `${origin} = 'app_owned' AND CASE WHEN json_valid(${payload}) THEN (
    (${childThreadId} IS NOT NULL AND (
      COALESCE(json_extract(${payload}, '$.childActivity.status'), ${status}) IN ('pending', 'running', 'waiting')
      OR json_extract(${payload}, '$.usageLimitPause.resetAt') IS NOT NULL
    ))
    OR (${status} IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND json_extract(${payload}, '$.completionDelivery.withNextTurn') IS NOT 1
      AND json_extract(${payload}, '$.completionDelivery.state') IN ('pending', 'claimed'))
  ) ELSE 0 END`;
};

export const routableSubagentSql = (alias?: string) => {
  const status = col(alias, "status");
  const childThreadId = col(alias, "child_thread_id");
  const providerThreadId = col(alias, "provider_thread_id");
  const payload = col(alias, "payload_json");
  return `${status} = 'completed'
    AND (${childThreadId} IS NOT NULL OR ${providerThreadId} IS NOT NULL)
    AND CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.remote') IS NULL ELSE 0 END`;
};

export const turnDeliverySubagentSql = (alias?: string) => {
  const payload = col(alias, "payload_json");
  return `CASE WHEN json_valid(${payload}) THEN (
    json_extract(${payload}, '$.completionDelivery.state') = 'claimed'
    OR json_extract(${payload}, '$.completionDelivery.withNextTurn') = 1
  ) ELSE 0 END`;
};

export const pendingProviderThreadSql = (alias?: string) => {
  const status = col(alias, "status");
  const payload = col(alias, "payload_json");
  return `${status} = 'active'
    OR CASE WHEN json_valid(${payload})
      THEN json_array_length(${payload}, '$.pendingBackgroundTasks') > 0
      ELSE 0 END`;
};

export const pendingAccountMoveThreadSql = (alias?: string) => {
  const archivedAt = col(alias, "archived_at");
  const deletedAt = col(alias, "deleted_at");
  const payload = col(alias, "payload_json");
  return `${archivedAt} IS NULL AND ${deletedAt} IS NULL
    AND CASE WHEN json_valid(${payload})
      THEN json_type(${payload}, '$.pendingAccountMove') = 'object'
      ELSE 0 END`;
};

/** Migration 63's index, and every read of the runs it holds. */
export const resultDeliveryRunSql = `CASE WHEN json_valid(payload_json)
  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
  ELSE 0 END`;

/** Migration 69's index: the chat's own subagents whose result Stop still has to call off. */
export const undeliveredSubagentSql = `origin = 'app_owned' AND CASE WHEN json_valid(payload_json)
  THEN COALESCE(json_extract(payload_json, '$.completionDelivery.state'), 'pending')
    NOT IN ('acknowledged', 'delivered', 'disposed')
  ELSE 0 END`;
