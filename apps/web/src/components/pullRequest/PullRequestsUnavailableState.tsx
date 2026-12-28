import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useOpenLink } from "~/browser/useOpenLink";
import { Fragment } from "react";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { ExternalLinkIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { PullRequestGlyph } from "./pullRequestIcons";

function renderInlineCodeText(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, index) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={`${index}-${part}`}
          className="rounded-md border border-border/60 bg-muted/65 px-1.5 py-0.5 font-mono text-2xs text-foreground"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

export function PullRequestsUnavailableState({
  title = "Could not load pull requests",
  error,
  onRetry,
  refreshing = false,
  gitHubUrl,
  offersSettings = false,
  threadRef,
}: {
  title?: string;
  error: string;
  onRetry?: () => void;
  refreshing?: boolean;
  gitHubUrl?: string;
  /** Leads to the page where a code host is connected. */
  offersSettings?: boolean;
  threadRef?: ScopedThreadRef | null;
}) {
  const openLink = useOpenLink(threadRef);
  return (
    <Empty className="scrollbar-gutter-both min-h-0 justify-center-safe overflow-y-auto [&>*]:shrink-0">
      <EmptyMedia variant="icon">
        <PullRequestGlyph.pullRequest />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {/* The caller names the fix — update the environment, install gh, sign in — so this
            shows its message rather than trying to infer one from the failure text. */}
        <EmptyDescription>{renderInlineCodeText(error)}</EmptyDescription>
      </EmptyHeader>
      {onRetry || gitHubUrl || offersSettings ? (
        <div className="flex flex-wrap justify-center gap-2">
          {onRetry ? (
            <Button
              size="sm"
              variant="outline"
              onClick={onRetry}
              disabled={refreshing}
              aria-busy={refreshing}
            >
              <RefreshIcon size="sm" refreshing={refreshing} />
              Try again
            </Button>
          ) : null}
          {gitHubUrl ? (
            <Button
              size="sm"
              variant="outline"
              render={
                <a
                  href={gitHubUrl}
                  onClick={(event) => {
                    event.preventDefault();
                    void openLink(gitHubUrl, { event }).catch(console.error);
                  }}
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
            >
              <ExternalLinkIcon aria-hidden className="size-3.5" />
              Open on GitHub
            </Button>
          ) : null}
          {offersSettings ? (
            <Button size="sm" variant="ghost" render={<Link to="/settings/source-control" />}>
              Open settings
            </Button>
          ) : null}
        </div>
      ) : null}
    </Empty>
  );
}
