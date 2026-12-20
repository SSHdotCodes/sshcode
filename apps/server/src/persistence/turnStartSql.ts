// Migration 65 and its queries must use identical SQLite expressions.
// Keep these literals fixed for existing databases. A new expression
// needs a migration that rebuilds its index.
// SQLite trim defaults to ASCII spaces; compact recognition uses JavaScript trim.
export const javascriptTrimWhitespace =
  " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

// Index expressions cannot use a bound trim argument. Only the fixed
// numeric character codes above enter this SQL. Corrupt historical rows
// must not prevent an upgrade or a later repair of the projection.
const trimCharacters = [...javascriptTrimWhitespace].map((c) => c.charCodeAt(0)).join(",");
export const compactMessageSql = `role = 'user' AND CASE WHEN json_valid(payload_json)
  THEN lower(trim(json_extract(payload_json, '$.text'), char(${trimCharacters}))) = '/compact'
  ELSE 0 END`;
export const linkedPullRequestSql = `CASE WHEN json_valid(payload_json)
  THEN json_array_length(payload_json, '$.pullRequests') > 0 ELSE 0 END`;

export const startedAtSql =
  "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.startedAt') END";
export const retryStatusSql =
  "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.automaticProviderRetry.status') END";
export const workspacePreparationSql =
  "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workspacePreparation.type') END";
export const hasContextHandoffSql =
  "CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.contextHandoffId') IS 'text' ELSE 0 END";
