import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type { ChangeRequest } from "@t3tools/contracts";

const Repository = Schema.Struct({
  full_name: Schema.String,
  owner: Schema.Struct({ login: Schema.String }),
});
const Branch = Schema.Struct({
  label: Schema.optional(Schema.NullOr(Schema.String)),
  ref: Schema.String,
  sha: Schema.String,
  repo: Schema.NullOr(Repository),
});

/**
 * The branch a pull request comes from. Once that branch or its fork is deleted, which many
 * servers do on merge, `ref` turns into `refs/pull/<number>/head` and only `label` keeps the name.
 */
export const forgejoHeadBranch = (head: {
  readonly ref: string;
  readonly label?: string | null | undefined;
}): string => (/^refs\/pull\/\d+\/head$/.test(head.ref) && head.label ? head.label : head.ref);

export const ForgejoPullRequestSchema = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.String,
  merged: Schema.Boolean,
  draft: Schema.optional(Schema.Boolean),
  base: Branch,
  head: Branch,
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.OptionFromNullOr(Schema.DateTimeUtcFromString)),
});
/**
 * `asked` is the repository as the checkout names it. The server answers for a renamed one under
 * its new name, while the remotes keep the old one, and that is what a branch and its project are
 * recognised by. The server redirects the old address.
 */
export function toForgejoChangeRequest(
  raw: typeof ForgejoPullRequestSchema.Type,
  asked?: string,
): ChangeRequest {
  const current = raw.base.repo?.full_name;
  const renamed =
    asked !== undefined && current !== undefined && current.toLowerCase() !== asked.toLowerCase();
  const headIsAsked = renamed && raw.head.repo?.full_name === current;
  return {
    provider: SourceControlProviderKind.make("forgejo"),
    number: raw.number,
    title: raw.title,
    url: renamed ? raw.html_url.replace(`/${current}/pulls/`, `/${asked}/pulls/`) : raw.html_url,
    state: raw.merged ? "merged" : raw.state === "closed" ? "closed" : "open",
    isDraft: raw.draft ?? /^(?:\[WIP\]|WIP:)/i.test(raw.title),
    baseRefName: raw.base.ref,
    headRefName: forgejoHeadBranch(raw.head),
    closedAt: raw.closed_at ?? null,
    mergedAt: raw.merged_at ?? null,
    updatedAt: raw.updated_at ?? Option.none(),
    isCrossRepository:
      raw.head.repo !== null &&
      raw.base.repo !== null &&
      raw.head.repo.full_name !== raw.base.repo.full_name,
    headRepositoryNameWithOwner: headIsAsked ? asked : (raw.head.repo?.full_name ?? null),
    headRepositoryOwnerLogin: headIsAsked
      ? (asked.split("/")[0] ?? null)
      : (raw.head.repo?.owner.login ?? null),
  };
}
