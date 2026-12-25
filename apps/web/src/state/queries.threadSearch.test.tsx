import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadSearch } from "./queries";

const searchResults = vi.hoisted(() => ({
  matches: [{ threadId: "thread-1", source: "user", snippet: "a link" }],
  isLoading: false,
  failed: false,
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: { label?: ReadonlyArray<unknown> }) =>
    String(atom.label?.[0]).includes("empty")
      ? { matches: [], isLoading: false, failed: false }
      : searchResults,
}));

const environmentIds = [EnvironmentId.make("local")];
type ThreadSearch = ReturnType<typeof useThreadSearch>;

function Probe(props: { query: string; onResult: (result: ThreadSearch) => void }) {
  props.onResult(useThreadSearch(environmentIds, props.query));
  return null;
}

describe("useThreadSearch", () => {
  let renderer: ReactTestRenderer | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the settled query and matches stable while typing, then reports the settled query", () => {
    const results: ThreadSearch[] = [];
    const render = (query: string) => {
      const element = <Probe query={query} onResult={(result) => results.push(result)} />;
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      return results.at(-1)!;
    };

    render("");
    const typing = ["li", "lin", "link "].map(render);
    expect(typing.map((result) => result.query)).toEqual(["", "", ""]);
    expect(new Set(typing.map((result) => result.matches)).size).toBe(1);
    expect(typing.every((result) => result.isPending)).toBe(true);

    act(() => {
      vi.advanceTimersByTime(75);
    });
    const settled = results.at(-1)!;
    expect(settled.query).toBe("link");
    expect(settled.matches).toBe(searchResults.matches);
    expect(settled.isPending).toBe(false);
    expect(settled.failed).toBe(false);

    // A failure belongs to the settled query and must disappear while typing the next one.
    try {
      searchResults.failed = true;
      expect(render("link").failed).toBe(true);
      expect(render("links").failed).toBe(false);
    } finally {
      searchResults.failed = false;
    }
  });

  it("keeps what was found on screen while the next letter is searched", () => {
    const results: ThreadSearch[] = [];
    const render = (query: string) => {
      const element = <Probe query={query} onResult={(result) => results.push(result)} />;
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      return results.at(-1)!;
    };
    const found = searchResults.matches;
    render("link");
    act(() => vi.advanceTimersByTime(75));
    expect(results.at(-1)).toMatchObject({ matches: found, query: "link", isPending: false });
    try {
      expect(render("links")).toMatchObject({ matches: found, query: "link", isPending: true });
      // The next search has begun and has nothing to show yet.
      searchResults.matches = [];
      searchResults.isLoading = true;
      act(() => vi.advanceTimersByTime(75));
      expect(results.at(-1)).toMatchObject({ matches: found, query: "link", isPending: true });
      searchResults.isLoading = false;
      expect(render("links")).toMatchObject({ matches: [], query: "links", isPending: false });
      // A cleared field forgets the answer.
      searchResults.matches = found;
      render("links");
      expect(render("")).toMatchObject({ matches: [], query: "" });
      expect(render("lamp")).toMatchObject({ matches: [], query: "" });
      expect(results.length).toBeLessThan(25);
    } finally {
      searchResults.matches = found;
      searchResults.isLoading = false;
    }
  });
});
