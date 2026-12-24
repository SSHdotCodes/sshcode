// Migration 66 and ProjectionStore shell reads must use identical SQLite
// expressions so the planner matches the partial indexes. Keep these literals
// fixed for existing databases; a new expression needs a migration that
// rebuilds its index.
// Corrupt historical rows must not prevent an upgrade or a later repair.
const col = (alias: string | undefined, name: string) => (alias ? `${alias}.${name}` : name);

export const userAuthoredMessageSql = (alias?: string) => {
  const payload = col(alias, "payload_json");
  return `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.createdBy') = 'user' ELSE 0 END`;
};

export const subagentThreadSql = (alias?: string) => {
  const payload = col(alias, "payload_json");
  return `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.lineage.relationshipToParent') = 'subagent' ELSE 0 END`;
};

export const subagentRootThreadIdSql = (alias?: string) => {
  const payload = col(alias, "payload_json");
  return `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.lineage.rootThreadId') END`;
};

export const subagentParentThreadIdSql = (alias?: string) => {
  const payload = col(alias, "payload_json");
  return `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.lineage.parentThreadId') END`;
};

export const providerThreadNativeIdSql = (alias?: string) => {
  const payload = col(alias, "payload_json");
  return `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.nativeThreadRef.nativeId') END`;
};
