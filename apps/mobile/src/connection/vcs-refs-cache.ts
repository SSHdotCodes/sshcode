import { VcsListRefsResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const VCS_REFS_CACHE_SCHEMA_VERSION = 1;
const StoredVcsRefs = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(VCS_REFS_CACHE_SCHEMA_VERSION),
    environmentId: Schema.String,
    cwd: Schema.String,
    refs: VcsListRefsResult,
  }),
);

export const decodeStoredVcsRefs = Schema.decodeUnknownEffect(StoredVcsRefs);
export const encodeStoredVcsRefs = Schema.encodeEffect(StoredVcsRefs);
