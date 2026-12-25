import { failureMessage } from "@t3tools/client-runtime/errors";
import { type ErrorComponentProps, useLocation, useRouter } from "@tanstack/react-router";
import { Check, Copy } from "lucide";
import { useEffect, useMemo } from "react";

import { MorphIcon } from "~/components/MorphIcon";
import { APP_DISPLAY_NAME } from "../branding";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useServerTrouble } from "../hooks/useServerTrouble";
import { isServerUnreachableError, nextServerRetryDelayMs } from "../lib/serverRetry";
import { serverTroubleAction } from "../lib/serverTrouble";
import { cn } from "../lib/utils";
import { errorReport } from "./rootRouteErrorReport";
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
        title={
          trouble?.title ??
          (retriesOnItsOwn ? "This computer doesn't answer" : "Something went wrong")
        }
        description={
          trouble?.detail ?? (retriesOnItsOwn ? "This page opens by itself once it does." : message)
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

const PAGE_FAILED =
  "This page could not be shown. Try again, or reload the app. The report below has the details.";

/** SSHCode's own errors carry a sentence for a person. What any other error says is in the report. */
function errorMessage(error: unknown): string {
  return typeof error === "object" && error !== null && "_tag" in error
    ? failureMessage(error, PAGE_FAILED)
    : PAGE_FAILED;
}
