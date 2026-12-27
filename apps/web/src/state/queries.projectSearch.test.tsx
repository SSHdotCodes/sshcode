import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ProjectSearchEntriesResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Answer = AsyncResult.AsyncResult<ProjectSearchEntriesResult, Error>;
const searches = vi.hoisted(() => ({ atoms: new Map<string, unknown>() }));

vi.mock("./filesystem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("./projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./projects")>();
  return {
    ...actual,
    projectContentSearch: ({ input }: { input: { query: string; useRegex: boolean } }) =>
      searches.atoms.get(`${input.useRegex ? "regex" : "text"} ${input.query}`),
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: ({ input }: { input: { cwd: string; query: string } }) =>
        searches.atoms.get(`${input.cwd} ${input.query}`),
    },
  };
});

import { useProjectContentSearch, useProjectPathSearch } from "./queries";

const environmentId = EnvironmentId.make("local");
type PathSearch = ReturnType<typeof useProjectPathSearch>;

function Probe(props: { cwd: string; query: string; onResult: (result: PathSearch) => void }) {
  props.onResult(useProjectPathSearch({ environmentId, cwd: props.cwd, query: props.query }, 20));
  return null;
}

type ContentSearch = ReturnType<typeof useProjectContentSearch>;

function ContentProbe(props: {
  query: string;
  useRegex: boolean;
  onResult: (result: ContentSearch) => void;
}) {
  props.onResult(
    useProjectContentSearch({
      environmentId,
      cwd: "/repo",
      query: props.query,
      caseSensitive: false,
      wholeWord: false,
      useRegex: props.useRegex,
    }),
  );
  return null;
}

describe("project searches", () => {
  let renderer: ReactTestRenderer | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
    searches.atoms.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the found files on screen until the next query's answer arrives", () => {
    const registry = AtomRegistry.make();
    let latest: PathSearch;
    const type = (query: string, cwd = "/repo") => {
      const answer = Atom.make<Answer>(AsyncResult.initial(true)).pipe(Atom.keepAlive);
      searches.atoms.set(`${cwd} ${query}`, answer);
      const element = (
        <RegistryContext.Provider value={registry}>
          <Probe cwd={cwd} query={query} onResult={(result) => (latest = result)} />
        </RegistryContext.Provider>
      );
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      act(() => vi.advanceTimersByTime(200));
      return (...paths: string[]) =>
        act(() =>
          registry.set(
            answer,
            AsyncResult.success({
              entries: paths.map((path) => ({ path, kind: "file" as const })),
              truncated: false,
            }),
          ),
        );
    };
    const shown = () => [latest.searchedTarget.query, latest.entries.map(({ path }) => path)];

    const answerFirst = type("app");
    expect(shown()).toEqual(["app", []]);
    answerFirst("src/app.ts", "src/appView.tsx");

    const answerSecond = type("appv");
    expect(latest!.isPending).toBe(true);
    // They still name the query they answer, so the message box refuses to insert one of them.
    expect(shown()).toEqual(["app", ["src/app.ts", "src/appView.tsx"]]);
    answerSecond("src/appView.tsx");
    expect(latest!.isPending).toBe(false);
    expect(shown()).toEqual(["appv", ["src/appView.tsx"]]);

    // Another folder's files are never kept.
    type("appv", "/other");
    expect(shown()).toEqual(["appv", []]);
  });

  it("keeps the found lines on screen until the next query's answer arrives", () => {
    const registry = AtomRegistry.make();
    let latest: ContentSearch;
    const type = (query: string, useRegex = false) => {
      const answer = Atom.make<AsyncResult.AsyncResult<unknown, Error>>(
        AsyncResult.initial(true),
      ).pipe(Atom.keepAlive);
      searches.atoms.set(`${useRegex ? "regex" : "text"} ${query}`, answer);
      const element = (
        <RegistryContext.Provider value={registry}>
          <ContentProbe
            query={query}
            useRegex={useRegex}
            onResult={(result) => (latest = result)}
          />
        </RegistryContext.Provider>
      );
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      act(() => vi.advanceTimersByTime(200));
      return (matches: string[]) =>
        act(() => registry.set(answer, AsyncResult.success({ matches, truncated: false })));
    };

    type("use")(["use a", "used b"]);
    const answerSecond = type("used");
    expect(latest!.isPending).toBe(true);
    expect(latest!.matches).toEqual(["use a", "used b"]);
    answerSecond(["used b"]);
    expect(latest!.isPending).toBe(false);
    expect(latest!.matches).toEqual(["used b"]);

    // Other options ask for something else.
    type("used", true);
    expect(latest!.matches).toEqual([]);
  });
});
