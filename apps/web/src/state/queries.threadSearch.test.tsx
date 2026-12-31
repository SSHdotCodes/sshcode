import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { useThreadSearch, useThreadSearchAhead } from "./queries";

const searchResults = vi.hoisted(() => ({
  matches: [{ environmentId: "local", threadId: "thread-1", source: "user", snippet: "a link" }],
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

function Probe(props: {
  computers?: EnvironmentId[];
  query: string;
  onResult: (result: ThreadSearch) => void;
}) {
  props.onResult(useThreadSearch(props.computers ?? environmentIds, props.query));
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

  it("drops hits from a disconnected computer and from a replaced query", () => {
    const results: ThreadSearch[] = [];
    const render = (query: string, computers: EnvironmentId[]) => {
      const element = (
        <Probe query={query} computers={computers} onResult={(result) => results.push(result)} />
      );
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      return results.at(-1)!;
    };
    const found = searchResults.matches;
    const remote = { ...found[0]!, environmentId: "remote" };
    try {
      const both = [...environmentIds, EnvironmentId.make("remote")];
      searchResults.matches = [...found, remote];
      expect(render("link", both).matches).toHaveLength(2);
      searchResults.matches = [];
      searchResults.isLoading = true;
      // Retain only answers from computers still included while a new search is pending.
      expect(render("links", environmentIds).matches).toEqual(found);
      expect(render("links", both).matches).toEqual(found);
      // Select all and paste a new search, then press Enter before the server answers.
      expect(render("orchard", both).matches).toEqual([]);
    } finally {
      searchResults.matches = found;
      searchResults.isLoading = false;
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

  it("leaves time for the computers to answer within 100 ms of a burst", () => {
    const settled = new Set<string>();
    const onResult = (result: ThreadSearch) => {
      if (result.query) settled.add(result.query);
    };
    for (const query of ["", "l", "la", "lam", "lamp"]) {
      act(() => vi.advanceTimersByTime(25));
      const element = <Probe query={query} onResult={onResult} />;
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
    }
    expect(settled.size).toBe(0);
    act(() => vi.advanceTimersByTime(50));
    expect([...settled]).toEqual(["lamp"]);
  });

  it("searches a letter typed after a pause at once, and a burst only when it ends", () => {
    const results: ThreadSearch[] = [];
    const type = (query: string, afterMs: number) => {
      act(() => vi.advanceTimersByTime(afterMs));
      const element = <Probe query={query} onResult={(result) => results.push(result)} />;
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      return results.at(-1)!.query;
    };
    type("", 0);
    expect(type("li", 100)).toBe("li");
    expect(["lin", "link", "links"].map((query) => type(query, 40))).toEqual(["li", "li", "li"]);
    act(() => vi.advanceTimersByTime(75));
    expect(results.at(-1)!.query).toBe("links");
    // At a normal pace every letter is answered as it is typed.
    expect(["link", "lin", "line"].map((query) => type(query, 120))).toEqual([
      "link",
      "lin",
      "line",
    ]);
  });

  it("asks for a rested letter before anything is redrawn for it, and for one search at a time", () => {
    const open = new Set<string>();
    const asked: string[] = [];
    vi.spyOn(appAtomRegistry, "mount").mockImplementation((atom) => {
      const label = String(atom.label?.[0]);
      asked.push(label);
      open.add(label);
      return () => open.delete(label);
    });
    function Ahead(props: { query: string }) {
      useThreadSearchAhead(environmentIds, props.query);
      return null;
    }
    const type = (query: string, afterMs: number) => {
      act(() => vi.advanceTimersByTime(afterMs));
      act(() => {
        if (renderer) renderer.update(<Ahead query={query} />);
        else renderer = create(<Ahead query={query} />);
      });
      return asked.length;
    };
    expect([type("", 0), type("l", 100)]).toEqual([0, 0]);
    // The second letter of a burst waits like the list does.
    expect([type("li", 40), type("lin", 120)]).toEqual([0, 1]);
    expect([...open][0]).toContain("lin");
    expect([type("lin ", 120), type("link", 120)]).toEqual([1, 2]);
    expect([...open]).toEqual([asked[1]]);
    expect(type("links", 40)).toBe(2);
    expect(open.size).toBe(0);
    vi.restoreAllMocks();
  });
});
