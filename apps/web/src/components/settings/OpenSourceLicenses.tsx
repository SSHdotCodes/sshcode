import { ChevronRightIcon, ExternalLinkIcon, SearchIcon } from "lucide-react";
import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";

import {
  decodeThirdPartyLicenseManifest,
  filterThirdPartyLicenseEntries,
  formatLicenseBundles,
  thirdPartyLicenseEntryKey,
  type ThirdPartyLicenseEntry,
  type ThirdPartyLicenseManifest,
} from "@t3tools/shared/thirdPartyLicenses";

import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

type LicenseManifestState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly manifest: ThirdPartyLicenseManifest };

let loadedManifest: ThirdPartyLicenseManifest | undefined;
let licenseManifestPromise: Promise<ThirdPartyLicenseManifest> | undefined;

async function fetchLicenseManifest(): Promise<ThirdPartyLicenseManifest> {
  const signal = AbortSignal.timeout(30_000);
  try {
    const response = await fetch(
      `${import.meta.env.BASE_URL.replace(/\/$/, "")}/third-party-licenses.json`,
      { signal },
    );
    if (!response.ok) {
      throw new Error(
        `The license manifest request failed with status ${String(response.status)}.`,
      );
    }
    loadedManifest = decodeThirdPartyLicenseManifest((await response.json()) as unknown);
    return loadedManifest;
  } catch (error) {
    if (signal.aborted) {
      throw new Error("The license manifest took too long to load.", { cause: error });
    }
    throw error;
  }
}

function loadLicenseManifest(): Promise<ThirdPartyLicenseManifest> {
  licenseManifestPromise ??= fetchLicenseManifest().catch((error: unknown) => {
    licenseManifestPromise = undefined;
    throw error;
  });
  return licenseManifestPromise;
}

// The list can have hundreds of notices. Only the old and new selection need to redraw.
const LicenseNoticeRow = memo(function LicenseNoticeRow({
  entry,
  open,
  onSelect,
}: {
  readonly entry: ThirdPartyLicenseEntry;
  readonly open: boolean;
  readonly onSelect: (entry: ThirdPartyLicenseEntry | null) => void;
}) {
  const panelId = useId();
  return (
    <article
      // Closed notices are a single row. Reserve its height offscreen, leaving the
      // expanded notice at its measured height even after scrolling away.
      className={
        open
          ? undefined
          : "[content-visibility:auto] [contain-intrinsic-block-size:2.5rem] sm:[contain-intrinsic-block-size:2.25rem]"
      }
    >
      <div className="flex min-h-10 items-center hover:bg-muted/35 sm:min-h-9">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => onSelect(open ? null : entry)}
          className="group flex cursor-pointer min-h-10 min-w-0 flex-1 items-center gap-2.5 px-3 text-left sm:min-h-9 sm:px-4"
        >
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-aria-expanded:rotate-90"
          />
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            <span className="truncate font-medium text-foreground">{entry.name}</span>
            {entry.version ? (
              <code className="shrink-0 text-xs text-muted-foreground">{entry.version}</code>
            ) : null}
          </span>
          <span className="max-w-[42%] shrink-0 truncate text-xs text-muted-foreground">
            {entry.license} · {formatLicenseBundles(entry.bundles)}
          </span>
        </button>
        {entry.sourceUrl ? (
          <Button
            aria-label={`View project source for ${entry.name}`}
            className="me-3 shrink-0 sm:me-4"
            render={<a href={entry.sourceUrl} rel="noreferrer noopener" target="_blank" />}
            size="icon-micro"
            title="Project source"
            variant="ghost-muted"
          >
            <ExternalLinkIcon aria-hidden className="size-3" />
          </Button>
        ) : null}
      </div>
      {/* Transition from a closed row, never on mount when a search restores an open row. */}
      <div
        id={panelId}
        className={
          open
            ? "grid grid-rows-[1fr] motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-160 motion-safe:ease-motion"
            : "grid grid-rows-[0fr] opacity-0"
        }
      >
        {open ? (
          <div className="overflow-hidden">
            <div className="px-9 pt-1 pb-4 sm:px-10">
              <pre className="max-w-[76ch] whitespace-pre-wrap break-words font-mono text-xs/5 text-foreground/80">
                {entry.noticeText}
              </pre>
            </div>
          </div>
        ) : null}
      </div>
    </article>
  );
});

function LicenseCount({
  filteredCount,
  totalCount,
}: {
  filteredCount: number;
  totalCount: number;
}) {
  return (
    <p className="whitespace-nowrap text-xs font-normal text-muted-foreground tabular-nums">
      {filteredCount === totalCount
        ? `${String(totalCount)} notices`
        : `${String(filteredCount)} of ${String(totalCount)}`}
    </p>
  );
}

function LicenseHeaderAction({
  query,
  onQueryChange,
  searchOpen,
  onSearchOpenChange,
  filteredCount,
  totalCount,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  searchOpen: boolean;
  onSearchOpenChange: (open: boolean) => void;
  filteredCount: number;
  totalCount: number;
}) {
  if (!searchOpen) {
    return (
      <div className="flex items-center gap-1.5">
        <LicenseCount filteredCount={filteredCount} totalCount={totalCount} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                aria-label="Search open-source licenses"
                onClick={() => onSearchOpenChange(true)}
                size="icon-micro"
                type="button"
                variant="ghost-muted"
              >
                <SearchIcon className="size-3" />
              </Button>
            }
          />
          <TooltipPopup side="top">Search licenses</TooltipPopup>
        </Tooltip>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <div className="hidden sm:block">
        <LicenseCount filteredCount={filteredCount} totalCount={totalCount} />
      </div>
      <InputGroup className="w-36 sm:w-44">
        <InputGroupAddon>
          <SearchIcon aria-hidden className="size-3" />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Search open-source licenses"
          autoFocus
          onBlur={() => {
            if (query.length === 0) onSearchOpenChange(false);
          }}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            onQueryChange("");
            onSearchOpenChange(false);
          }}
          placeholder="Search licenses"
          size="sm"
          type="search"
          value={query}
        />
      </InputGroup>
    </div>
  );
}

// The cause (a dev server's HTML fallback, a timeout, a bad manifest) is not the user's to read.
function LicenseManifestError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3 px-3 py-5 sm:px-4">
      <p className="text-sm text-foreground">Couldn't load the license list.</p>
      <Button type="button" size="xs" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

export function OpenSourceLicensesPanel() {
  const [state, setState] = useState<LicenseManifestState>(() =>
    loadedManifest ? { status: "ready", manifest: loadedManifest } : { status: "loading" },
  );
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [openEntry, setOpenEntry] = useState<ThirdPartyLicenseEntry | null>(null);

  useEffect(() => {
    if (state.status !== "loading") return;
    let cancelled = false;
    void loadLicenseManifest().then(
      (manifest) => {
        if (!cancelled) setState({ status: "ready", manifest });
      },
      () => {
        if (!cancelled) setState({ status: "error" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [state.status]);

  const entries = state.status === "ready" ? state.manifest.entries : [];
  const filteredEntries = useMemo(
    () => filterThirdPartyLicenseEntries(entries, query),
    [entries, query],
  );
  const retry = useCallback(() => setState({ status: "loading" }), []);

  return (
    <SettingsPageContainer>
      <SettingsSection
        title="Third-party notices"
        headerAction={
          state.status === "ready" ? (
            <LicenseHeaderAction
              query={query}
              onQueryChange={setQuery}
              searchOpen={searchOpen}
              onSearchOpenChange={setSearchOpen}
              filteredCount={filteredEntries.length}
              totalCount={entries.length}
            />
          ) : null
        }
      >
        {state.status === "ready" ? (
          <div className="text-base sm:text-sm">
            {filteredEntries.length > 0 ? (
              filteredEntries.map((entry) => (
                <LicenseNoticeRow
                  key={thirdPartyLicenseEntryKey(entry)}
                  entry={entry}
                  open={openEntry === entry}
                  onSelect={setOpenEntry}
                />
              ))
            ) : (
              <p className="px-3 py-8 text-center text-sm/6 text-muted-foreground sm:px-4">
                No licenses match that search.
              </p>
            )}
          </div>
        ) : state.status === "error" ? (
          <LicenseManifestError onRetry={retry} />
        ) : (
          <p className="px-3 py-5 text-sm/6 text-muted-foreground sm:px-4">
            Loading open-source notices…
          </p>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
