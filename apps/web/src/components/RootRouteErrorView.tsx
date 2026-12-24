import { type ErrorComponentProps, useLocation, useRouter } from "@tanstack/react-router";
import { Check, Copy } from "lucide";
import { useEffect, useMemo } from "react";

import { MorphIcon } from "~/components/MorphIcon";
import { APP_DISPLAY_NAME, APP_VERSION } from "../branding";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useServerTrouble } from "../hooks/useServerTrouble";
import { isServerUnreachableError, nextServerRetryDelayMs } from "../lib/serverRetry";
import { serverTroubleAction } from "../lib/serverTrouble";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { StandalonePage, StandalonePageHeader } from "./ui/standalone-page";

export function RootRouteErrorView({ error }: ErrorComponentProps) {
  const router = useRouter();
  const message = errorMessage(error);
  // Router pathname rather than window.location: desktop uses hash history, where the window path is always "/".
  const pathname = useLocation({ select: (location) => location.pathname });
  const report = useMemo(() => errorReport(error, pathname), [error, pathname]);
  const retriesOnItsOwn = isServerUnreachableError(error);
  const serverTrouble = useServerTrouble();
  const trouble = retriesOnItsOwn ? serverTrouble : null;
  const troubleAction = trouble && serverTroubleAction(trouble);

  // A server that didn't answer is usually restarting or updating: keep
  // trying, and right away when the network or the window comes back.
  useEffect(() => {
    if (!retriesOnItsOwn) return;
    let stopped = false;
    let timer: number | undefined;
    const schedule = () => {
      if (!stopped) timer = window.setTimeout(retry, nextServerRetryDelayMs(Date.now()));
    };
    const retry = () => {
      window.clearTimeout(timer);
      void router.invalidate().finally(schedule);
    };
    schedule();
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
    };
  }, [retriesOnItsOwn, router]);

  return (
    <StandalonePage tone="error">
      <StandalonePageHeader
        eyebrow={APP_DISPLAY_NAME}
        title={trouble?.title ?? "Something went wrong."}
        description={
          trouble?.detail ??
          (retriesOnItsOwn
            ? `${message} Trying again on its own until the server answers.`
            : message)
        }
      />

      <div className="mt-5 flex flex-wrap gap-2">
        <Button size="sm" onClick={troubleAction?.onClick ?? (() => void router.invalidate())}>
          {troubleAction?.label ?? "Try again"}
        </Button>
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          Reload app
        </Button>
        <CopyErrorButton report={report} />
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
        <p className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Error report</p>
        <pre className="max-h-64 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs whitespace-pre-wrap text-foreground/85">
          {report}
        </pre>
      </div>
    </StandalonePage>
  );
}

/** Copies the full error report and swaps to a check mark for a moment as confirmation. */
function CopyErrorButton({ report }: { report: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "error-report" });

  return (
    <Button size="sm" variant="outline" onClick={() => copyToClipboard(report)}>
      <MorphIcon className={cn(isCopied && "text-success")} icon={isCopied ? Check : Copy} />
      {isCopied ? "Copied" : "Copy error"}
    </Button>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return "An unexpected router error occurred.";
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return "No additional error details are available.";
  }
}

const MAX_ERROR_CAUSE_DEPTH = 5;

/**
 * Full error text for bug reports: app build, page path, time, then the stack
 * and any cause chain. Takes the pathname only so tokens in the query never
 * land on the clipboard.
 */
function errorReport(error: unknown, pathname: string): string {
  const lines = [
    `${APP_DISPLAY_NAME} ${APP_VERSION}`,
    `Path: ${pathname}`,
    `Time: ${new Date().toISOString()}`,
    "",
    errorDetails(error),
  ];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    lines.push("", "Caused by:", errorDetails(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join("\n");
}
