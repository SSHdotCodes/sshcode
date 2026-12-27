import {
  WRAPPED_WAIT_MS,
  countingYear,
  emptyYear,
  missingNotice,
} from "@t3tools/client-runtime/wrapped/story";
import type { WrappedReport } from "@t3tools/client-runtime/wrapped/report";
import { useCanGoBack, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";

import { useWrapped } from "../../state/wrapped";
import { WrappedStory } from "./WrappedStory";

function Quiet({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "Escape") onClose();
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-year-night px-6 text-center text-year-word">
      <div className="drag-region absolute inset-x-0 top-0 h-10" />
      <p role="status" className="text-lg font-medium">
        {children}
      </p>
      <button
        type="button"
        className="h-9 rounded-md bg-white/12 px-3.5 text-sm font-medium text-year-light outline-none hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-year-light focus-visible:ring-inset"
        onClick={onClose}
      >
        Back
      </button>
    </div>,
    document.body,
  );
}

export function WrappedPage() {
  const { report, computers, loading, year } = useWrapped();
  const router = useRouter();
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const [waited, setWaited] = useState(false);
  // A computer that answers later must not start the story over.
  const [story, setStory] = useState<{ report: WrappedReport; notice: string | undefined } | null>(
    null,
  );
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), WRAPPED_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  if (story === null && report !== null && report.turns > 0 && (!loading || waited))
    setStory({ report, notice: missingNotice(computers) });

  const close = () => {
    if (canGoBack) router.history.back();
    else void navigate({ to: "/" });
  };
  if (story !== null)
    return <WrappedStory report={story.report} notice={story.notice} onClose={close} />;
  if (loading && !waited) return <Quiet onClose={close}>{countingYear(year)}</Quiet>;
  return <Quiet onClose={close}>{missingNotice(computers) ?? emptyYear(year)}</Quiet>;
}
