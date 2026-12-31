import { lazyChunk, lazyWithPreload } from "~/lib/lazyWithPreload";
import { Suspense } from "react";

const LegacySidebar = lazyChunk(() => import("../LegacySidebar"));

const loading = <div className="min-h-0 flex-1" aria-busy="true" />;

export function LegacyThreadSidebar() {
  return (
    <Suspense fallback={loading}>
      <LegacySidebar />
    </Suspense>
  );
}

// Let search take focus as soon as the code arrives, without Suspense's minimum fallback time.
export const SettingsSidebarNav = lazyWithPreload(
  () => import("../settings/SettingsSidebarNav").then((module) => module.SettingsSidebarNav),
  { placeholder: loading },
);
