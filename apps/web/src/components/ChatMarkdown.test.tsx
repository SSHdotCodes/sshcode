// @vitest-environment jsdom

import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "../lib/assistantTextSelection";
import { EnvironmentId, type AuthEnvironmentScope } from "@t3tools/contracts";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { collectThreadFindRanges, useThreadFindHighlights } from "./chat/threadFindHighlights";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

import { MarkdownFindContext } from "./chat/markdownFindContext";
import { act, useState, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  chatMarkdownClipboardPayload,
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
} from "../markdown-clipboard";
import { getSyntaxHighlighterPromise } from "../lib/syntaxHighlighting";
import { GitHubIcon } from "./Icons";
import { Button } from "./ui/button";
import { WebsiteLetterTile } from "./WebsiteLetterTile";
import { toastManager } from "./ui/toast";
import { setMarkdownTaskChecked } from "./files/filePreviewMode";

const privacy = vi.hoisted(() => ({ hidden: false }));
vi.mock("~/hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    ...(await import("~/test/namesShown")),
    usePrivacyMode: () => privacy.hidden,
    usePrivacyLabel: () => privacyLabel.bind(null, privacy.hidden),
  };
});
vi.mock("../hooks/useFileMetadata", () => ({ useFileMetadata: () => null }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("./chat/MermaidDiagram", () => ({
  // Real Mermaid needs layout APIs jsdom lacks; a rendered diagram is an SVG.
  MermaidDiagram: () => <svg aria-label="Diagram" />,
}));
vi.mock("../hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
// Pinned here so these tests hold whichever way Website icons defaults.
const websiteIcons = vi.hoisted(() => ({ enabled: true }));
vi.mock("../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useSettings")>();
  const defaults = actual.getClientSettings();
  const on = { ...defaults, websiteIconsEnabled: true };
  const off = { ...defaults, websiteIconsEnabled: false };
  return {
    ...actual,
    useClientSettings: (select?: (value: typeof defaults) => unknown) => {
      const settings = websiteIcons.enabled ? on : off;
      return select ? select(settings) : settings;
    },
  };
});
vi.mock("./ui/tooltip", async () => {
  const { cloneElement, isValidElement } = await import("react");
  return {
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    TooltipTrigger({
      render,
      children,
    }: ComponentProps<typeof import("./ui/tooltip").TooltipTrigger>) {
      if (!isValidElement(render)) return <>{children}</>;
      return children === undefined ? render : cloneElement(render, undefined, children);
    },
    TooltipPopup: () => null,
  };
});
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/session")>();
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const grantedScopes = new Set<AuthEnvironmentScope>(AuthStandardClientScopes);
  const hasScope = (environmentId: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    environmentId !== null && grantedScopes.has(scope);
  return {
    ...actual,
    useEnvironmentScope: hasScope,
    readEnvironmentScope: hasScope,
    usePreparedConnection: () => ({ _tag: "Loading" }),
  };
});
vi.mock("../state/entities", () => ({
  readThreadShell: () => null,
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
}));
vi.mock("../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
  usePreferredEditor: () => [null, vi.fn()],
}));
vi.mock("~/lib/openPullRequestLink", () => ({
  findProjectOnChangeRequestHost: () => undefined,
  parseChangeRequestUrl: () => null,
  resolvePullRequestPreviewTarget: () => null,
  useOpenChangeRequestLink: () => vi.fn(),
}));

import ChatMarkdown, {
  createHighlightCacheKey,
  canUseMarkdownFileShellActions,
  hasMarkdownFilePrimaryAction,
  rehypeKeepTrailingPunctuation,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./ChatMarkdown";

function codeButton(renderer: ReactTestRenderer, label: string) {
  const button = renderer.root
    .findAllByType(Button)
    .find((instance) => instance.props["aria-label"] === label);
  if (!button) throw new Error(`Missing code button: ${label}`);
  return button.props as ComponentProps<typeof Button>;
}

describe("Markdown code previews", () => {
  it.each([
    ["tsx app/(auth)/[id]/page.tsx", "app/(auth)/[id]/page.tsx"],
    ["svelte {1,3} src/routes/+page.svelte", "src/routes/+page.svelte"],
    ["md docs/übung/$id.md", "docs/übung/$id.md"],
    ["ts ./src/main.ts", "./src/main.ts"],
    ["ts @scope/pkg/a.ts", "@scope/pkg/a.ts"],
    ["ts {1,3} (see a.ts) --port=3.x", null],
  ])("names a code block after the file in ```%s", async (info, title) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(<ChatMarkdown cwd={undefined} text={"```" + info + "\na;\n```"} />),
      );
      expect(
        host.querySelector("[data-fence-title]")?.getAttribute("data-fence-title") ?? null,
      ).toBe(title);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(["md", "markdown"])(
    "renders a settled %s fence and keeps its source copyable",
    async (language) => {
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const source = "---\ntitle: Draft\n---\n\n# Release notes\n\nThis is **ready**.";
      const text = ["```" + language, source, "```"].join("\n");
      const button = (label: string) =>
        host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      const writeText = vi.fn(async () => {});
      const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      try {
        await act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} />));
        expect(button("Show rendered Markdown")).toBeNull();
        await act(async () =>
          root.render(
            <ChatMarkdown cwd={undefined} text={text} previewMarkdownFences isStreaming />,
          ),
        );
        expect(button("Show rendered Markdown")).toBeNull();
        await act(async () =>
          root.render(<ChatMarkdown cwd={undefined} text={text} previewMarkdownFences />),
        );
        await act(async () => button("Show rendered Markdown")!.click());
        expect(host.querySelector("h1")?.textContent).toBe("Release notes");
        expect(host.querySelector("strong")?.textContent).toBe("ready");
        expect(host.textContent).not.toContain("title: Draft");
        await act(async () => button("Copy code")!.click());
        expect(writeText).toHaveBeenCalledWith(source);
        await act(async () => button("Show Markdown source")!.click());
        expect(host.querySelector("h1")).toBeNull();
      } finally {
        await act(async () => root.unmount());
        host.remove();
        if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    },
  );
});

describe("ChatMarkdown words in angle brackets", () => {
  const render = (text: string) =>
    new DOMParser().parseFromString(
      renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text={text} />),
      "text/html",
    ).body;

  it.each([
    "Set <PORT> and <your-key> first.",
    "Pass <file name> to it.",
    "It returns Promise<string> now.",
    "Use Stream<S> here.",
    "Stop if a<b and c>d or n<max and max>0.",
    "The <Table> and <Input> components moved.",
    "Move the <script> tag to the end.",
    "Fix the <title> here.",
    "The page has a <textarea> and an <iframe> in it.",
    "Add a <template> to it.",
    "The closing </template> is missing.",
    "<name>",
  ])("keeps the words and what follows: %s", (sentence) => {
    const body = render(`${sentence}\n\nThen **reload** the page.\n\n- one\n- two </title> x`);
    expect([...body.querySelectorAll("p")].map((paragraph) => paragraph.textContent)).toEqual([
      sentence,
      "Then reload the page.",
    ]);
    expect(body.querySelector("strong")?.textContent).toBe("reload");
    expect(body.querySelectorAll("li")).toHaveLength(2);
    expect(body.querySelector("s, input, table")).toBeNull();
  });

  it("shows an answer that starts with the name of a script tag", () => {
    expect(render("<script> comes last.\n\nThen reload.").textContent).toContain("Then reload.");
  });

  it("still formats HTML and hides tags around their content", () => {
    const body = render(
      "Press <kbd>Ctrl</kbd>, H<sub>2</sub>O<br>next<BR>line <button>Go</button> <Foo>x</Foo> <!-- no --><script>alert(1)</script>\n\n<center>\n\n**Mid**\n\n</center>\n\n<title>\n\nhidden\n\n</title>",
    );
    expect(body.querySelector("kbd")?.textContent).toBe("Ctrl");
    expect(body.querySelectorAll("br")).toHaveLength(2);
    expect(body.querySelector("strong")?.textContent).toBe("Mid");
    expect(body.textContent).toContain("line Go x");
    expect(body.textContent).not.toMatch(/[<>]|alert/);
  });
});

describe("ChatMarkdown bare anchor placeholders", () => {
  it.each(["<A>", "<a>", "<a >", "<a/>", "<A/>", "<a />"])(
    "preserves unmatched %s without linking later blocks",
    (token) => {
      const text = `- **"From ${token}"** appears in the header.\n\n- **Tests:** cover inheritance.\n\nThe deferred move continues on B.\n\nSee <a href="https://example.com">the link</a>.`;
      const document = new DOMParser().parseFromString(
        renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text={text} />),
        "text/html",
      );

      expect(document.querySelector("strong")?.textContent).toBe(`"From ${token}"`);
      expect([...document.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
        "the link",
      ]);
      expect(document.querySelectorAll("li")).toHaveLength(2);
      expect(
        [...document.querySelectorAll("p")].map((paragraph) => paragraph.textContent),
      ).toContain("The deferred move continues on B.");
    },
  );

  it.each(["</a>  ", "<div>more</div>\n</a>"])(
    "preserves a paired anchor closing in the raw block %s",
    (closing) => {
      const document = new DOMParser().parseFromString(
        renderToStaticMarkup(
          <ChatMarkdown cwd="/tmp/project" text={`See <a>label\n\n${closing}\n\nfinish`} />,
        ),
        "text/html",
      );
      expect(document.querySelector("p")?.textContent).toBe("See label");
    },
  );

  it("preserves a paired anchor after comment-looking raw text", () => {
    const document = new DOMParser().parseFromString(
      renderToStaticMarkup(
        <ChatMarkdown cwd="/tmp/project" text="See <a>label<script><!-- </script> --></a>" />,
      ),
      "text/html",
    );
    expect(document.querySelector("p")?.textContent).toBe("See label -->");
  });

  it.each(["<!-- </a> -->", '<div title="</a>">more</div>', '<script>"</a>"</script>'])(
    "ignores apparent closing anchors inside %s",
    (html) => {
      const document = new DOMParser().parseFromString(
        renderToStaticMarkup(
          <ChatMarkdown cwd="/tmp/project" text={`Before <A>.\n\n${html}\n\nAfter.`} />,
        ),
        "text/html",
      );
      expect(document.querySelector("p")?.textContent).toBe("Before <A>.");
      expect(document.querySelectorAll("a")).toHaveLength(0);
    },
  );

  it("preserves paired HTML anchors, details, markdown links, and inline code", () => {
    const text =
      'Bare <a>label</a>, <a id="section"></a>, `<A>`, and [docs](https://example.com).\n\n<details><summary>More</summary>Details</details>';
    const document = new DOMParser().parseFromString(
      renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text={text} />),
      "text/html",
    );

    expect([...document.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
      "label",
      "",
      "docs",
    ]);
    expect(document.querySelector("code")?.textContent).toBe("<A>");
    expect(document.querySelector("[data-markdown-details]")?.textContent).toContain("More");
  });
});

describe("ChatMarkdown context references", () => {
  it("renders text and image references through the chip renderer, with readable fallback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    const text =
      "See [Terminal output](t3-context://v1/terminal/term-1) and ![Error image](t3-context://v1/image/img-1).";
    try {
      await act(async () => {
        renderer = create(
          <ChatMarkdown
            cwd={undefined}
            text={text}
            renderContextReference={({ kind, label }) => (
              <button>
                {kind}: {label}
              </button>
            )}
          />,
        );
      });
      expect(
        renderer!.root.findAllByType("button").map((button) => button.children.join("")),
      ).toEqual(["terminal: Terminal output", "image: Error image"]);
      expect(renderer!.root.findAllByType("img")).toHaveLength(0);
      expect(renderer!.root.findAllByType("a")).toHaveLength(0);
      await act(async () => {
        renderer!.update(<ChatMarkdown cwd={undefined} text={text} />);
      });
      expect(renderer!.root.findAllByType("span").map((span) => span.children.join(""))).toEqual([
        "Terminal output",
        "Error image",
      ]);
      expect(renderer!.root.findAllByType("img")).toHaveLength(0);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      vi.unstubAllGlobals();
    }
  });

  it("reads formatted context labels through nested markup instead of the context id", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    const seen: Array<string> = [];
    try {
      await act(async () => {
        renderer = create(
          <ChatMarkdown
            cwd={undefined}
            text="See [**Bold** `code`](t3-context://v1/terminal/term-1)."
            renderContextReference={({ kind, label }) => {
              seen.push(`${kind}: ${label}`);
              return <button>{label}</button>;
            }}
          />,
        );
      });
      expect(seen).toEqual(["terminal: Bold code"]);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      vi.unstubAllGlobals();
    }
  });
});

describe("ChatMarkdown favicon privacy", () => {
  it("suppresses private link images while preserving public links across updates", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    try {
      await act(async () => {
        renderer = create(markdown("https://example.com"));
      });
      expect(renderer!.root.findAllByType("img").map((image) => image.props.src)).toEqual([
        "https://www.google.com/s2/favicons?domain=example.com&sz=32",
      ]);
      for (const url of ["http://192.168.1.10:8080", "http://localhost:3000", "http://home.arpa"]) {
        await act(async () => {
          renderer!.update(markdown(url));
        });
        expect(renderer!.root.findAllByType("img")).toHaveLength(0);
      }
      await act(async () => {
        renderer!.update(markdown("https://example.com"));
      });
      expect(renderer!.root.findAllByType("img")).toHaveLength(1);
      // GitHub links draw the brand mark in currentColor instead of fetching a favicon.
      await act(async () => {
        renderer!.update(markdown("https://github.com/pingdotgg/t3code/pull/1"));
      });
      expect(renderer!.root.findAllByType("img")).toHaveLength(0);
      expect(renderer!.root.findAllByType(GitHubIcon)).toHaveLength(1);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      vi.unstubAllGlobals();
    }
  });

  it("draws a local letter tile and requests no icon when Website icons is off", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    websiteIcons.enabled = false;
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(<ChatMarkdown cwd="/tmp/project" text="[Link](https://example.com)" />);
      });
      expect(renderer!.root.findAllByType("img")).toHaveLength(0);
      expect(renderer!.root.findAllByType(WebsiteLetterTile)).toHaveLength(1);
    } finally {
      websiteIcons.enabled = true;
      await act(async () => {
        renderer?.unmount();
      });
      vi.unstubAllGlobals();
    }
  });
});

describe("ChatMarkdown streaming", () => {
  it("keeps earlier paragraph nodes when a streamed reply settles", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <ChatMarkdown
            cwd="/tmp/project"
            text={"First paragraph.\n\nSecond paragraph.\n\nLast"}
            isStreaming
          />,
        );
      });
      const previous = host.querySelectorAll(".chat-markdown > p");
      expect(previous).toHaveLength(3);

      await act(async () => {
        root.render(
          <ChatMarkdown
            cwd="/tmp/project"
            text={"First paragraph.\n\nSecond paragraph.\n\nLast paragraph."}
          />,
        );
      });
      const settled = host.querySelectorAll(".chat-markdown > p");
      expect(settled).toHaveLength(3);
      expect(settled[0]).toBe(previous[0]);
      expect(settled[1]).toBe(previous[1]);
      expect(settled[2]?.textContent).toBe("Last paragraph.");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("parses a reply once when its streaming finishes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const parsed = vi.fn();
    const countingPlugins = [() => () => void parsed()];
    let renderer: ReactTestRenderer | undefined;
    const message = (isStreaming: boolean) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text="Parsed once when done"
        extraRemarkPlugins={countingPlugins}
        isStreaming={isStreaming}
      />
    );
    try {
      await act(async () => {
        renderer = create(message(true));
      });
      await act(async () => {
        renderer!.update(message(false));
      });
      expect(parsed).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("shows and copies colored output without the terminal codes and never runs it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const source = "\u001b[1;32mPASS\u001b[0m  reader";
    const text = "```bash\n" + source + "\n```";
    try {
      await getSyntaxHighlighterPromise("bash");
      for (const isStreaming of [true, false]) {
        await act(async () =>
          root.render(
            <ChatMarkdown
              cwd={undefined}
              text={isStreaming ? text.slice(0, -4) : text}
              isStreaming={isStreaming}
              onRunShellCommand={vi.fn()}
            />,
          ),
        );
        const output = container.querySelector("pre")!;
        expect(output.textContent).toBe("PASS  reader\n");
        expect(output.querySelector("span")?.style.color).toBeTruthy();
        const selection = window.getSelection()!;
        selection.selectAllChildren(container.querySelector(".chat-markdown")!);
        expect(chatMarkdownClipboardPayload(selection)?.text).toBe("PASS  reader");
        expect(container.querySelector('[aria-label="Run in terminal"]')).toBeNull();
      }
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!.click(),
      );
      expect(writeText).toHaveBeenCalledWith("PASS  reader");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("runs only a complete single-line shell block after a click", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onRunShellCommand = vi.fn();
    let renderer: ReactTestRenderer | undefined;
    const message = (text: string, isStreaming = false) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        isStreaming={isStreaming}
        onRunShellCommand={onRunShellCommand}
      />
    );
    try {
      await act(async () => {
        renderer = create(message("```bash\necho hello\n```", true));
      });
      const mounted = renderer!;
      expect(
        mounted.root
          .findAllByType(Button)
          .some((button) => button.props["aria-label"] === "Run in terminal"),
      ).toBe(false);

      await act(async () => {
        mounted.update(message("```bash\necho hello\n```"));
      });
      await act(async () => {
        codeButton(mounted, "Run in terminal").onClick?.({} as never);
      });
      expect(onRunShellCommand).toHaveBeenCalledExactlyOnceWith("echo hello");

      for (const text of [
        "~~~bash\necho tilde\n~~~",
        "```Bash\necho capital\n```",
        "> ```bash\n> echo quote\n> ```",
        "````bash\necho four\n````",
      ]) {
        await act(async () => {
          mounted.update(message(text));
        });
        expect(codeButton(mounted, "Run in terminal")).toBeDefined();
      }

      for (const text of [
        "```bash\necho one\necho two\n```",
        "```typescript\necho hello\n```",
        "```bash\n\n```",
        "```bash\necho hello\n\n```",
        "```bash\necho hello\\\n```",
        "```bash\necho safe \u202e#\n```",
        "```bash\necho incomplete",
        "~~~bash\necho incomplete",
        "````bash\necho incomplete\n```",
        '<pre><code class="language-bash">echo html</code></pre>',
      ]) {
        await act(async () => {
          mounted.update(message(text));
        });
        expect(
          mounted.root
            .findAllByType(Button)
            .some((button) => button.props["aria-label"] === "Run in terminal"),
        ).toBe(false);
      }
    } finally {
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });

  it.each(["finished", "streamed"])(
    "keeps a long %s fence searchable without mounting every token up front",
    async (arrival) => {
      await getSyntaxHighlighterPromise("typescript");
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const visibility = new Map<Element, (visible: boolean) => void>();
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(private readonly callback: IntersectionObserverCallback) {}
          observe(target: Element) {
            visibility.set(target, (isIntersecting) =>
              this.callback(
                [{ target, isIntersecting } as IntersectionObserverEntry],
                this as unknown as IntersectionObserver,
              ),
            );
          }
          unobserve(target: Element) {
            visibility.delete(target);
          }
          disconnect() {
            visibility.clear();
          }
        },
      );
      const host = document.createElement("div");
      host.dataset.timelineRowId = "answer";
      const scope = host.appendChild(document.createElement("div"));
      scope.dataset.threadFindText = "true";
      document.body.append(host);
      const root = createRoot(scope);
      const selection = document.getSelection()!;
      const lines = Array.from({ length: 1_000 }, (_, i) => `const item${i} = "<b>&";`);
      lines[42] = arrival;
      const source = lines.join("\n") + "\n";
      const show = (streaming = false) =>
        act(async () =>
          root.render(
            <ChatMarkdown
              cwd={undefined}
              text={"~~~ts\n" + source + (streaming ? "" : "~~~")}
              isStreaming={streaming}
            />,
          ),
        );
      try {
        if (arrival === "streamed") {
          await show(true);
          await show();
          await act(async () => root.render(null));
        }
        await show();
        const code = host.querySelector("pre code")!;
        expect(code.textContent).toBe(source);
        expect(code.querySelectorAll(".line").length).toBeLessThan(lines.length / 2);
        const match = collectThreadFindRanges(host, "item512")[0]!.range;
        expect(match.toString()).toBe("item512");
        const middle = [...visibility.keys()].find((part) =>
          part.textContent?.includes("item512"),
        )!;
        // Rich paste includes tokens that have never been drawn. Copying must leave the live
        // selection in its plain text node, even for a partial token or a section boundary.
        const checkPaste = (expected: string) => {
          const payload = chatMarkdownClipboardPayload(selection)!;
          const pasted = new DOMParser().parseFromString(payload.html, "text/html");
          expect(payload.text).toBe(expected);
          expect(pasted.body.textContent).toBe(expected);
          expect(pasted.querySelector("span[style]")).not.toBeNull();
          expect(middle.querySelector(".line")).toBeNull();
        };
        selection.setBaseAndExtent(middle.firstChild!, 1, middle.firstChild!, 4);
        checkPaste("ons");
        const following = middle.nextElementSibling!.firstChild!;
        selection.setBaseAndExtent(
          middle.firstChild!,
          middle.textContent!.length - 4,
          following,
          4,
        );
        checkPaste(middle.textContent!.slice(-4) + following.textContent!.slice(0, 4));
        selection.selectAllChildren(scope.querySelector(".chat-markdown")!);
        const rich = chatMarkdownClipboardPayload(selection)!;
        const pasted = new DOMParser().parseFromString(rich.html, "text/html");
        expect(pasted.querySelector("code")?.textContent).toBe(source);
        expect(pasted.querySelectorAll(".line").length).toBeGreaterThanOrEqual(lines.length);
        selection.removeAllRanges();
        selection.addRange(match);
        await act(async () => visibility.get(middle)!(true));
        expect(selection.toString()).toBe("item512");
        selection.removeAllRanges();
        await act(async () => visibility.get(middle)!(true));
        const line = [...middle.querySelectorAll(".line")].find(
          (node) => node.textContent === lines[512],
        )!;
        expect(line.querySelector("span[style]")).not.toBeNull();
        expect(code.querySelector("b")).toBeNull();
        selection.selectAllChildren(line);
        const next = [...visibility.keys()].find((part) => part.textContent?.includes("item700"))!;
        await act(async () => visibility.get(next)!(true));
        await act(async () => visibility.get(middle)?.(false));
        expect(selection.toString()).toBe(lines[512]);
        expect(line.isConnected).toBe(true);
        selection.removeAllRanges();
        await act(async () => {
          document.dispatchEvent(new Event("selectionchange"));
        });
        expect(middle.querySelector(".line")).toBeNull();
        expect(collectThreadFindRanges(host, "item512")[0]!.range.toString()).toBe("item512");
        await act(async () => {
          visibility.get(next)!(false);
          visibility.get(middle)!(true);
        });
        expect(next.querySelector(".line")).toBeNull();
        expect(middle.querySelector(".line span[style]")).not.toBeNull();
        expect(code.textContent).toBe(source);
      } finally {
        selection.removeAllRanges();
        await act(async () => root.unmount());
        host.remove();
        vi.unstubAllGlobals();
      }
      expect(visibility.size).toBe(0);
    },
  );

  it("keeps text selected on the last line of code when the next line arrives", async () => {
    await getSyntaxHighlighterPromise("typescript");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const selection = document.getSelection()!;
    const show = (text: string) =>
      act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} isStreaming />));
    try {
      const first = "```typescript\nconst value = 1;";
      await show(first);
      const code = host.querySelector(".chat-markdown-shiki code")!;
      selection.selectAllChildren(code.querySelector("span")!);
      expect(selection.toString()).toBe("const value = 1;");

      await show(first + "\nexport { value };");
      expect(code.textContent).toContain("export { value };");
      expect(selection.toString()).toBe("const value = 1;");
    } finally {
      selection.removeAllRanges();
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("does not retokenize completed lines when streaming finishes", async () => {
    const highlighter = await getSyntaxHighlighterPromise("typescript");
    const enqueue = vi.fn();
    const createStreamTokenizer = highlighter.createStreamTokenizer.bind(highlighter);
    vi.spyOn(highlighter, "createStreamTokenizer").mockImplementation((...args) => {
      const tokenizer = createStreamTokenizer(...args);
      const originalEnqueue = tokenizer.enqueue.bind(tokenizer);
      vi.spyOn(tokenizer, "enqueue").mockImplementation((chunk) => {
        enqueue(chunk);
        return originalEnqueue(chunk);
      });
      return tokenizer;
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    const text = "```typescript\nconst completed = 1;\nconst current = 2;";
    try {
      await act(async () => {
        renderer = create(<ChatMarkdown cwd="/tmp/project" text={text} isStreaming />);
      });
      expect(enqueue).toHaveBeenCalled();
      enqueue.mockClear();
      await act(async () => {
        renderer!.update(<ChatMarkdown cwd="/tmp/project" text={text + "\n```"} />);
      });
      expect(enqueue.mock.calls.every(([code]) => !code.includes("const completed"))).toBe(true);
    } finally {
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("lets go of a code block's tokenizer once the block is finished", async () => {
    const highlighter = await getSyntaxHighlighterPromise("typescript");
    const createStreamTokenizer = highlighter.createStreamTokenizer.bind(highlighter);
    let held = 0;
    let made = 0;
    const spy = vi.spyOn(highlighter, "createStreamTokenizer").mockImplementation((...args) => {
      const tokenizer = createStreamTokenizer(...args);
      const dispose = tokenizer.dispose.bind(tokenizer);
      held += 1;
      made += 1;
      vi.spyOn(tokenizer, "dispose").mockImplementation(() => {
        held -= 1;
        dispose();
      });
      return tokenizer;
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let text = "Four files:\n\n";
    const message = (isStreaming: boolean) => (
      <ChatMarkdown cwd="/tmp/project" text={text} isStreaming={isStreaming} />
    );
    let renderer!: ReactTestRenderer;
    const show = (more: string, isStreaming = true) => {
      text += more;
      return act(async () => renderer.update(message(isStreaming)));
    };
    try {
      await act(async () => {
        renderer = create(message(true));
      });
      for (const name of ["first", "second", "third", "fourth"]) {
        await show("```typescript\nconst ");
        await show(`${name} = `);
        await show("1;");
        expect(held).toBe(1);
        await show("\nexport {};");
        await show("\n```\n\n");
        await show(`That was ${name}.\n\n`);
        expect(held).toBe(0);
      }
      expect(made).toBe(4);
      const shown = JSON.stringify(renderer.toJSON());
      for (const name of ["first", "second", "third", "fourth"]) expect(shown).toContain(name);
      await show("Done.", false);
      expect([held, made]).toEqual([0, 4]);
    } finally {
      await act(async () => renderer.unmount());
      vi.unstubAllGlobals();
      spy.mockRestore();
    }
  });

  it("recovers highlighting after a failed fence changes without resetting its controls", async () => {
    const highlighter = await getSyntaxHighlighterPromise("text");
    const codeToTokens = highlighter.codeToTokens.bind(highlighter);
    let fail = true;
    vi.spyOn(highlighter, "codeToTokens").mockImplementation((...args) => {
      if (fail) throw new Error("Temporary highlighter failure");
      return codeToTokens(...args);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;

    try {
      await act(async () => {
        renderer = create(
          <ChatMarkdown cwd="/tmp/project" text={"```text\ninitial\n```"} isStreaming />,
        );
      });
      const mounted = renderer!;
      const codeBlock = mounted.root.findByProps({ "data-language": "text" });
      const initialWrap = codeBlock.props["data-wrap"] === "true";
      const wrap = codeButton(mounted, initialWrap ? "Disable line wrap" : "Wrap lines");
      await act(async () => {
        wrap.onClick?.({} as Parameters<NonNullable<typeof wrap.onClick>>[0]);
      });
      expect(mounted.root.findAllByProps({ className: "chat-markdown-shiki" })).toHaveLength(0);

      fail = false;
      await act(async () => {
        mounted.update(
          <ChatMarkdown cwd="/tmp/project" text={"```text\nrecovered\n```"} isStreaming />,
        );
      });
      expect(mounted.root.findAllByProps({ className: "chat-markdown-shiki" })).toHaveLength(1);
      expect(mounted.root.findByProps({ "data-language": "text" })).toBe(codeBlock);
      expect(codeBlock.props["data-wrap"]).toBe(String(!initialWrap));
    } finally {
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it.each(["rejected", "unavailable", "throws"])(
    "shows a toast when the code clipboard is %s without claiming success",
    async (failure) => {
      const writeText = vi.fn(() => {
        const error = new Error("Clipboard permission denied");
        if (failure === "throws") throw error;
        return Promise.reject(error);
      });
      vi.stubGlobal("navigator", failure === "unavailable" ? {} : { clipboard: { writeText } });
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const toast = vi.spyOn(toastManager, "add").mockReturnValue("copy-error");
      vi.spyOn(console, "error").mockImplementation(() => {});
      let renderer: ReactTestRenderer | undefined;
      try {
        await act(async () => {
          renderer = create(<ChatMarkdown cwd="/tmp/project" text={"```text\nCopy this\n```"} />);
        });
        const copy = codeButton(renderer!, "Copy code");
        await act(async () => {
          await copy.onClick?.({} as Parameters<NonNullable<typeof copy.onClick>>[0]);
        });
        expect(toast).toHaveBeenCalledTimes(1);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            title: "Could not copy",
            description:
              failure === "unavailable"
                ? "This page may not copy, because it is not open over https. Select the text and copy it yourself."
                : "Clipboard permission denied",
          }),
        );
        expect(codeButton(renderer!, "Copy code")).toBeDefined();
      } finally {
        await act(async () => renderer?.unmount());
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    },
  );

  it("does not keep the check from a previous copy after the clipboard refuses a retry", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(toastManager, "add").mockReturnValue("copy-error");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const container = document.createElement("div");
    const root = createRoot(container);
    const button = (label: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    try {
      await act(async () =>
        root.render(<ChatMarkdown cwd={undefined} text={"```text\nExample\n```"} />),
      );
      await act(async () => button("Copy code")!.click());
      await act(async () => button("Copied")!.click());
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(button("Copy code")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("confirms a copy of code that grew while the clipboard took it", async () => {
    let written = () => {};
    const writeText = vi.fn(() => new Promise<void>((resolve) => (written = resolve)));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (code: string) =>
      act(async () =>
        root.render(<ChatMarkdown cwd={undefined} isStreaming text={"```text\n" + code} />),
      );
    const button = (label: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    try {
      await render("first li");
      await act(async () => button("Copy code")!.click());
      await render("first line\nsecond");
      await act(async () => written());
      expect(writeText).toHaveBeenCalledExactlyOnceWith("first li");
      expect(button("Copied")).not.toBeNull();
      await render("first line\nsecond line");
      expect(button("Copied")).not.toBeNull();
      await render("something else");
      expect(button("Copied")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("copies code on a page served over plain HTTP, which has no Clipboard API", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const copied: string[] = [];
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: () => copied.push((document.activeElement as HTMLTextAreaElement).value) > 0,
    });
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(<ChatMarkdown cwd="/tmp/project" text={"```text\nCopy this\n```"} />);
      });
      await act(async () => {
        await codeButton(renderer!, "Copy code").onClick?.({} as never);
      });
      expect(copied).toEqual(["Copy this"]);
      expect(codeButton(renderer!, "Copied")).toBeDefined();
    } finally {
      await act(async () => renderer?.unmount());
      Reflect.deleteProperty(document, "execCommand");
      vi.unstubAllGlobals();
    }
  });

  it("preserves code controls and details without highlighting an unchanged fence again", async () => {
    const highlighter = await getSyntaxHighlighterPromise("text");
    // A fence that arrives finished is highlighted in one go.
    const highlight = vi.spyOn(highlighter, "codeToHtml");
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let renderer: ReactTestRenderer | undefined;
    const text = [
      "```text",
      "First code block",
      "```",
      "",
      "<details><summary>More</summary>",
      "",
      "Details content",
      "",
      "</details>",
      "",
      "Streaming reply",
    ].join("\n");

    try {
      await act(async () => {
        renderer = create(<ChatMarkdown cwd="/tmp/project" text={text} isStreaming />);
      });
      const mounted = renderer!;
      const codeBlock = mounted.root.findByProps({ "data-language": "text" });
      const initialWrap = codeBlock.props["data-wrap"] === "true";
      const wrap = codeButton(mounted, initialWrap ? "Disable line wrap" : "Wrap lines");
      const copy = codeButton(mounted, "Copy code");
      await act(async () => {
        wrap.onClick?.({} as Parameters<NonNullable<typeof wrap.onClick>>[0]);
        copy.onClick?.({} as Parameters<NonNullable<typeof copy.onClick>>[0]);
      });

      const detailsButton = mounted.root.find(
        (instance) =>
          instance.type === "button" && instance.props["data-markdown-details-summary"] === "",
      );
      await act(async () => {
        detailsButton.props.onClick({ nativeEvent: new Event("click") });
      });
      const details = mounted.root.findByProps({ "data-markdown-details": "" });
      expect(details.props["data-markdown-details-open"]).toBe("true");
      expect(writeText).toHaveBeenCalledWith("First code block");
      expect(highlight).toHaveBeenCalledTimes(1);

      for (let index = 0; index < 10; index += 1) {
        await act(async () => {
          mounted.update(<ChatMarkdown cwd="/tmp/project" text={`${text} ${index}`} isStreaming />);
        });
      }

      expect(highlight).toHaveBeenCalledTimes(1);
      expect(mounted.root.findByProps({ "data-language": "text" })).toBe(codeBlock);
      expect(codeBlock.props["data-wrap"]).toBe(String(!initialWrap));
      expect(mounted.root.findByProps({ "data-markdown-details": "" })).toBe(details);
      expect(details.props["data-markdown-details-open"]).toBe("true");
      expect(codeButton(mounted, "Copied")).toBeDefined();
      await act(async () => {
        mounted.update(
          <ChatMarkdown
            cwd="/tmp/project"
            text={text.replace("First code block", "Updated code block")}
            isStreaming
          />,
        );
      });
      const copyUpdated = codeButton(mounted, "Copy code");
      await act(async () => {
        copyUpdated.onClick?.({} as Parameters<NonNullable<typeof copyUpdated.onClick>>[0]);
      });
      expect(writeText).toHaveBeenLastCalledWith("Updated code block");
      expect(codeButton(mounted, "Copied")).toBeDefined();
      expect(highlight).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => renderer?.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("edits the current task text and marker after reusing a renderer", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    let editedText: string | undefined;
    const message = (text: string) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        onTaskListChange={({ markerOffset, checked }) => {
          editedText = setMarkdownTaskChecked(text, markerOffset, checked);
          renderer!.update(message(editedText));
        }}
      />
    );

    try {
      await act(async () => {
        renderer = create(message("- [ ] First\n- [ ] Second"));
      });
      const mounted = renderer!;
      const originalInput = mounted.root.findAllByType("input")[1]!;
      await act(async () => {
        mounted.update(message("- [ ] A longer first task\n- [ ] Second"));
      });

      const input = mounted.root.findAllByType("input")[1]!;
      const listItem = mounted.root.findAllByType("li")[1]!;
      const { onChange } = input.props as ComponentProps<"input">;
      if (!onChange) throw new Error("Task checkbox has no edit handler");
      await act(async () => {
        onChange({
          currentTarget: {
            checked: true,
            closest: () => ({
              dataset: { taskMarkerOffset: String(listItem.props["data-task-marker-offset"]) },
            }),
          },
        } as unknown as Parameters<typeof onChange>[0]);
      });

      expect(input).toBe(originalInput);
      expect(editedText).toBe("- [ ] A longer first task\n- [x] Second");
      expect(mounted.root.findAllByType("input")[1]!.props.checked).toBe(true);
    } finally {
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("canUseMarkdownFileShellActions", () => {
  const environmentId = EnvironmentId.make("environment-1");

  it("allows editor and file manager actions for local environments", () => {
    expect(canUseMarkdownFileShellActions(environmentId, "local-exec", true)).toBe(true);
  });

  it("hides shell actions until the environment mode is resolved", () => {
    expect(canUseMarkdownFileShellActions(environmentId, "local-exec", false)).toBe(false);
  });

  it("hides editor and file manager actions for remote environments", () => {
    expect(canUseMarkdownFileShellActions(environmentId, "remote-links", true)).toBe(false);
    expect(canUseMarkdownFileShellActions(environmentId, "remote-unavailable", true)).toBe(false);
  });

  it("hides shell actions when no environment owns the markdown", () => {
    expect(canUseMarkdownFileShellActions(null, "local-exec", true)).toBe(false);
  });
});

describe("hasMarkdownFilePrimaryAction", () => {
  it("keeps the chip interactive when an editor, browser, or panel can open it", () => {
    expect(
      hasMarkdownFilePrimaryAction({
        canOpenInEditor: true,
        canOpenInBrowser: false,
        canOpenInPanel: false,
      }),
    ).toBe(true);
    expect(
      hasMarkdownFilePrimaryAction({
        canOpenInEditor: false,
        canOpenInBrowser: true,
        canOpenInPanel: false,
      }),
    ).toBe(true);
    expect(
      hasMarkdownFilePrimaryAction({
        canOpenInEditor: false,
        canOpenInBrowser: false,
        canOpenInPanel: true,
      }),
    ).toBe(true);
  });

  it("removes the link affordance when no primary action can open the file", () => {
    expect(
      hasMarkdownFilePrimaryAction({
        canOpenInEditor: false,
        canOpenInBrowser: false,
        canOpenInPanel: false,
      }),
    ).toBe(false);
  });
});

describe("ChatMarkdown skill chips", () => {
  it("updates digit-leading skill labels when discovered skills change", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    const text = "Use $2spec with a $20k budget.";
    try {
      await act(async () => {
        renderer = create(<ChatMarkdown cwd="/tmp/project" text={text} />);
      });
      const mounted = renderer!;
      const labels = (label: string) =>
        mounted.root.findAllByType("span").filter((node) => node.children.includes(label));
      expect(labels("2Spec")).toHaveLength(0);

      await act(async () => {
        mounted.update(
          <ChatMarkdown
            cwd="/tmp/project"
            text={text}
            skills={[
              { name: "2spec", displayName: "2Spec" },
              { name: "20k", displayName: "MoneySkill" },
            ]}
          />,
        );
      });
      expect(labels("2Spec")).toHaveLength(1);
      expect(labels("MoneySkill")).toHaveLength(0);

      await act(async () => {
        mounted.update(<ChatMarkdown cwd="/tmp/project" text={text} skills={[]} />);
      });
      expect(labels("2Spec")).toHaveLength(0);
    } finally {
      await act(async () => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("ChatMarkdown file option chips", () => {
  it("links file locations in an answer without changing the copied sentence", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      const text = "Read \"src/a b/file.ts:12:4\" and 'src/b.ts:7'. Start at src/c.ts:28.";
      const links = () => [...host.querySelectorAll("[data-markdown-file-link]")];
      for (const isStreaming of [true, false]) {
        await act(async () =>
          root.render(
            <ChatMarkdown cwd="/sample" plainValues text={text} isStreaming={isStreaming} />,
          ),
        );
        expect(links().map((link) => link.textContent)).toEqual([
          "file.ts · L12:C4",
          "b.ts · L7",
          "c.ts · L28",
        ]);
        const selection = window.getSelection()!;
        selection.selectAllChildren(host.querySelector(".chat-markdown")!);
        const copy = chatMarkdownClipboardPayload(selection)!;
        expect(copy.text).toBe(text);
        expect(new DOMParser().parseFromString(copy.html, "text/html").body.textContent).toBe(text);
      }
      const other =
        "See [src/a.ts:2](https://docs.test), example.com:443 and v1.0:42. Ambiguous src/a b/file.ts:12.\n\n```text\nsrc/a.ts:5\n```";
      await act(async () => root.render(<ChatMarkdown cwd="/sample" plainValues text={other} />));
      expect(links()).toHaveLength(0);
      await act(async () =>
        root.render(<ChatMarkdown cwd="/sample" plainValues externalContent text={text} />),
      );
      expect(links()).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the fallback button text selectable", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown cwd="/tmp/project" text="[Source](/tmp/project/src/main.ts)" />,
    );

    expect(html).toContain("<button");
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain("select-text");
  });

  it.each([true, false])(
    "renders Codex file citations as file chips with parseRawHtml=%s",
    (parseRawHtml) => {
      const html = renderToStaticMarkup(
        <ChatMarkdown
          cwd="/tmp/project"
          text={
            'Created :codex-file-citation{path="/tmp/project/outputs/report.xlsx" purpose="output"}.'
          }
          lineBreaks={!parseRawHtml}
          parseRawHtml={parseRawHtml}
        />,
      );

      expect(html).not.toContain("codex-file-citation");
      expect(html).toContain("data-markdown-file-link");
      expect(html).toContain(
        'data-markdown-copy="[report.xlsx](/tmp/project/outputs/report.xlsx)"',
      );
      expect(html).toContain("report.xlsx");
    },
  );

  it("leaves an unfinished streaming citation visible until it is complete", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={'Created :codex-file-citation{path="/tmp/project/outputs/report.xlsx"'}
        isStreaming
      />,
    );

    expect(html).toContain(":codex-file-citation");
    expect(html).not.toContain("data-markdown-file-link");
  });

  it("leaves malformed and similarly named file directives literal", () => {
    for (const text of [
      ':codex-file-citation{purpose="output"}',
      ':codex-file-citation-extra{path="/tmp/project/outputs/report.xlsx"}',
    ]) {
      const html = renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text={text} />);

      expect(html).toContain(text.replaceAll('"', "&quot;"));
      expect(html).not.toContain("data-markdown-file-link");
    }
  });

  it("preserves Codex file citation examples inside code", () => {
    const directive = ':codex-file-citation{path="/tmp/project/outputs/report.xlsx"}';
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={`Example: \`${directive}\`\n\n\`\`\`text\n${directive}\n\`\`\``}
      />,
    );

    expect(html.match(/:codex-file-citation/g)).toHaveLength(2);
    expect(html).not.toContain("data-markdown-file-link");
  });

  it("preserves escaped Codex file citations as literal text", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={'Example: \\:codex-file-citation{path="/tmp/project/outputs/report.xlsx"}'}
      />,
    );

    expect(html).toContain(":codex-file-citation");
    expect(html).not.toContain("data-markdown-file-link");
  });

  it("does not create a nested link for citations inside link text", () => {
    const directive = ':codex-file-citation{path="/tmp/project/outputs/report.xlsx"}';
    const html = renderToStaticMarkup(
      <ChatMarkdown cwd="/tmp/project" text={`[See ${directive}](https://example.com)`} />,
    );
    const renderedText = html.replace(/<[^>]+>/g, "");

    expect(renderedText).toContain("codex-file-citation");
    expect(html).not.toContain("data-markdown-file-link");
  });

  it("renders file citations created by over-indented list recovery", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={'-       Created :codex-file-citation{path="/tmp/project/outputs/report.xlsx"}'}
      />,
    );

    expect(html).not.toContain("<pre>");
    expect(html).toContain("Created ");
    expect(html).toContain("data-markdown-file-link");
    expect(html).toContain("report.xlsx");
  });

  it("disambiguates Codex citations with the same basename", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          'Changed :codex-file-citation{path="/tmp/project/src/index.ts"} and :codex-file-citation{path="/tmp/project/test/index.ts"}.'
        }
      />,
    );

    expect(html).toContain("index.ts · project/src");
    expect(html).toContain("index.ts · project/test");
  });

  it("preserves rejected citations created by over-indented list recovery", () => {
    const malformedHtml = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={'Leading text before list.\n\n-       Bad :codex-file-citation{purpose="output"}'}
      />,
    );
    const nestedLinkHtml = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          'Leading text before list.\n\n-       [Bad :codex-file-citation{path="/tmp/project/report.xlsx"}](https://example.com)'
        }
      />,
    );
    const nestedLinkText = nestedLinkHtml.replace(/<[^>]+>/g, "");

    expect(malformedHtml).toContain(
      "<li>Bad :codex-file-citation{purpose=&quot;output&quot;}</li>",
    );
    expect(nestedLinkText).toContain(
      "Bad :codex-file-citation{path=&quot;/tmp/project/report.xlsx&quot;}",
    );
  });
});

describe("sent Markdown markers", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each(["1.", "2)", "-", "+", "*", "##", ">>>", "1.\r\n\r\n2)"])(
    "shows a sent message made of bare markers %j and finds the same characters",
    async (text) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const host = document.createElement("div");
      const root = createRoot(host);
      try {
        await act(async () =>
          root.render(
            <ChatMarkdown
              text={text}
              cwd={undefined}
              lineBreaks
              writtenListNumbers
              parseRawHtml={false}
            />,
          ),
        );
        const expected = text.replace(/\s/g, "");
        expect(host.textContent?.replace(/\s/g, "")).toBe(expected);
        const segments = searchableMessageSegments({ role: "user", text, streaming: false });
        expect(segments?.join("").replace(/\s/g, "")).toBe(expected);
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it("keeps actual list, heading, rule and code markup in sent messages", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      for (const [text, selector] of [
        ["1. first\n2.", "ol"],
        ["# Title", "h1"],
        ["---", "hr"],
        ["    1.", "pre"],
      ] as const) {
        await act(async () =>
          root.render(
            <ChatMarkdown
              text={text}
              cwd={undefined}
              lineBreaks
              writtenListNumbers
              parseRawHtml={false}
            />,
          ),
        );
        expect(host.querySelector(selector), text).toBeTruthy();
      }
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("ChatMarkdown Codex follow-up suggestions", () => {
  it.each([true, false])("renders the label with parseRawHtml=%s", (parseRawHtml) => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          'Done.\n\n- :codex-followup[Prepare print version]{prompt="Prepare the document for printing."}'
        }
        lineBreaks={!parseRawHtml}
        parseRawHtml={parseRawHtml}
      />,
    );

    expect(html).toContain("Prepare print version");
    expect(html).not.toContain("codex-followup");
    expect(html).not.toContain("Prepare the document for printing.");
  });

  it("shows typed list numbers as typed only where asked", () => {
    const numbers = (text: string, writtenListNumbers: boolean) => {
      const list = document.createElement("div");
      list.innerHTML = renderToStaticMarkup(
        <ChatMarkdown
          cwd={undefined}
          text={text}
          lineBreaks
          parseRawHtml={false}
          writtenListNumbers={writtenListNumbers}
        />,
      );
      return [...list.querySelectorAll("ol")].map((ol) => {
        let next = ol.start;
        const shown = [...ol.children].map((item) => {
          const number = Number(item.getAttribute("value") ?? next);
          next = number + 1;
          return number;
        });
        return { shown, gutter: ol.style.getPropertyValue("--list-gutter") };
      });
    };
    const answers = "3. yes\n5. no\n6) later\n\ntext\n\n8. a\n   1. b\n   4. c\n12. d";
    expect(numbers(answers, true)).toEqual([
      { shown: [3, 5], gutter: "" },
      { shown: [6], gutter: "" },
      { shown: [8, 12], gutter: "4ch" },
      { shown: [1, 4], gutter: "" },
    ]);
    expect(numbers("1. a\n1. b\n1. c", false)).toEqual([{ shown: [1, 2, 3], gutter: "" }]);
  });

  it("keeps the label of a malformed follow-up created by over-indented list recovery", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text="-       Next :codex-followup[Prepare print version]"
      />,
    );

    expect(html).toContain("<li>Next :codex-followup[Prepare print version]</li>");
  });
});

const ARTIFACT_TEMPLATE_DIRECTIVE =
  '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}';

describe("ChatMarkdown artifact-template cards", () => {
  it.each([true, false])("renders the Codex result card with parseRawHtml=%s", (parseRawHtml) => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={ARTIFACT_TEMPLATE_DIRECTIVE}
        parseRawHtml={parseRawHtml}
        onUseArtifactTemplate={() => undefined}
      />,
    );

    expect(html).not.toContain("::artifact-template");
    expect(html).toContain("data-chat-markdown-artifact-template");
    expect(html).toContain('data-artifact-kind="document"');
    expect(html).toContain('data-markdown-copy="Hello World (Document template)\n\n"');
    expect(html).toContain('data-skill-name="artifact-template-hello-world"');
    expect(html).toContain("Hello World");
    expect(html).toContain("Document template");
    expect(html).toContain("Use template");
    expect(html).not.toContain("<p><div");
  });

  it("renders a passive card outside a composer-backed timeline", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown cwd="/tmp/project" text={ARTIFACT_TEMPLATE_DIRECTIVE} />,
    );

    expect(html).toContain("data-chat-markdown-artifact-template");
    expect(html).not.toContain("Use template");
  });

  it("leaves malformed and unfinished artifact-template directives literal", () => {
    const malformed =
      '::artifact-template{skill_name="artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}';
    const unfinished = ARTIFACT_TEMPLATE_DIRECTIVE.slice(0, -1);

    for (const text of [malformed, unfinished]) {
      const html = renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text={text} />);
      expect(html).toContain("::artifact-template");
      expect(html).not.toContain("data-chat-markdown-artifact-template");
    }
  });

  it("leaves escaped and similarly named artifact-template directives literal", () => {
    for (const text of [
      `\\${ARTIFACT_TEMPLATE_DIRECTIVE}`,
      ARTIFACT_TEMPLATE_DIRECTIVE.replace("::artifact-template", "::artifact-template-extra"),
    ]) {
      const html = renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text={text} />);

      expect(html).toContain("::artifact-template");
      expect(html).not.toContain("data-chat-markdown-artifact-template");
    }
  });

  it("preserves artifact-template examples inside code", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={`\`${ARTIFACT_TEMPLATE_DIRECTIVE}\`\n\n\`\`\`text\n${ARTIFACT_TEMPLATE_DIRECTIVE}\n\`\`\``}
      />,
    );

    expect(html.match(/::artifact-template/g)).toHaveLength(2);
    expect(html).not.toContain("data-chat-markdown-artifact-template");
  });
});

describe("ChatMarkdown heading levels", () => {
  it("exposes headings below the host heading without changing their tags", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        text={"# Top\n\n## Section\n\n###### Fine print"}
        headingLevelOffset={3}
      />,
    );

    expect(html).toContain('<h1 id="user-content-top" aria-level="4">Top</h1>');
    expect(html).toContain('<h2 id="user-content-section" aria-level="5">Section</h2>');
    expect(html).toContain('<h6 id="user-content-fine-print" aria-level="6">Fine print</h6>');
  });

  it("leaves heading levels alone when the markdown is not nested", () => {
    const html = renderToStaticMarkup(<ChatMarkdown cwd="/tmp/project" text="# Top" />);

    expect(html).toContain('<h1 id="user-content-top">Top</h1>');
  });
});

describe("shouldUseMarkdownFileBrowserPrimaryAction", () => {
  it("uses the browser when it is the only available primary action", () => {
    expect(
      shouldUseMarkdownFileBrowserPrimaryAction({
        iconPath: "/tmp/report.html",
        canOpenInEditor: false,
        canOpenInBrowser: true,
        canOpenInPanel: false,
      }),
    ).toBe(true);
  });

  it("preserves the normal editor and panel defaults for HTML files", () => {
    expect(
      shouldUseMarkdownFileBrowserPrimaryAction({
        iconPath: "/tmp/report.html",
        canOpenInEditor: true,
        canOpenInBrowser: true,
        canOpenInPanel: false,
      }),
    ).toBe(false);
    expect(
      shouldUseMarkdownFileBrowserPrimaryAction({
        iconPath: "/tmp/report.html",
        canOpenInEditor: false,
        canOpenInBrowser: true,
        canOpenInPanel: true,
      }),
    ).toBe(false);
  });

  it("continues to open PDF files in the browser by default", () => {
    expect(
      shouldUseMarkdownFileBrowserPrimaryAction({
        iconPath: "/tmp/report.pdf",
        canOpenInEditor: true,
        canOpenInBrowser: true,
        canOpenInPanel: true,
      }),
    ).toBe(true);
  });
});

describe("ChatMarkdown Windows file links", () => {
  const environmentId = EnvironmentId.make("env-windows");

  it.each([true, false])("preserves drive paths with parseRawHtml=%s", (parseRawHtml) => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="C:/Users/shawn/project"
        environmentId={environmentId}
        text="[Open](C:/Users/shawn/project/src/main.ts)"
        lineBreaks={!parseRawHtml}
        parseRawHtml={parseRawHtml}
      />,
    );

    expect(html).toContain('href="C:/Users/shawn/project/src/main.ts"');
    expect(html).toContain("data-markdown-file-link");
  });

  it.each([true, false])("normalizes backslashes with parseRawHtml=%s", (parseRawHtml) => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="C:/Users/shawn/project"
        environmentId={environmentId}
        text={String.raw`[Open](C:\Users\shawn\project\src\main.ts)`}
        lineBreaks={!parseRawHtml}
        parseRawHtml={parseRawHtml}
      />,
    );

    expect(html).toContain('href="C:/Users/shawn/project/src/main.ts"');
    expect(html).toContain("data-markdown-file-link");
  });

  it.each([true, false])(
    "keeps backslashes CommonMark would read as escapes with parseRawHtml=%s",
    (parseRawHtml) => {
      const html = renderToStaticMarkup(
        <ChatMarkdown
          cwd="C:/Users/shawn/project"
          environmentId={environmentId}
          text={String.raw`[settings](C:\Users\shawn\.claude\settings.json)`}
          lineBreaks={!parseRawHtml}
          parseRawHtml={parseRawHtml}
        />,
      );

      expect(html).toContain('href="C:/Users/shawn/.claude/settings.json"');
    },
  );

  it.each([true, false])(
    "distinguishes same-named backslash paths with parseRawHtml=%s",
    (parseRawHtml) => {
      const html = renderToStaticMarkup(
        <ChatMarkdown
          cwd="C:/Users/shawn/project"
          environmentId={environmentId}
          text={String.raw`[Source](C:\Users\shawn\project\src\index.ts) and [Test](C:\Users\shawn\project\test\index.ts)`}
          lineBreaks={!parseRawHtml}
          parseRawHtml={parseRawHtml}
        />,
      );

      expect(html).toContain("index.ts · project/src");
      expect(html).toContain("index.ts · project/test");
    },
  );

  it.each([true, false])(
    "does not disambiguate the same file in links and inline code with parseRawHtml=%s",
    (parseRawHtml) => {
      const path = String.raw`C:\Users\shawn\project\src\main.ts`;
      const html = renderToStaticMarkup(
        <ChatMarkdown
          cwd="C:/Users/shawn/project"
          environmentId={environmentId}
          text={`[Source](${path}) and \`${path}\``}
          lineBreaks={!parseRawHtml}
          parseRawHtml={parseRawHtml}
        />,
      );

      expect(html.match(/data-markdown-file-link/g)).toHaveLength(2);
      expect(html).not.toContain("main.ts ·");
    },
  );

  it.each([true, false])("preserves reference links with parseRawHtml=%s", (parseRawHtml) => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="C:/Users/shawn/project"
        environmentId={environmentId}
        text={"[Open][source]\n\n[source]: C:/Users/shawn/project/src/main.ts"}
        lineBreaks={!parseRawHtml}
        parseRawHtml={parseRawHtml}
      />,
    );

    expect(html).toContain('href="C:/Users/shawn/project/src/main.ts"');
    expect(html).toContain("data-markdown-file-link");
  });

  it.each([true, false])("still rejects unsafe schemes with parseRawHtml=%s", (parseRawHtml) => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="C:/Users/shawn/project"
        environmentId={environmentId}
        text="[unsafe](javascript:alert(1)) and [unknown](d:alert(1))"
        lineBreaks={!parseRawHtml}
        parseRawHtml={parseRawHtml}
      />,
    );

    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("d:alert");
    expect(html).not.toContain("data-markdown-file-link");
  });
});

it("opens a disclosure only when find selects a match inside it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal("CSS", { highlights, escape: (value: string) => value });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const openStates = () =>
    [...container.querySelectorAll("[data-markdown-details-open]")].map((node) =>
      node.getAttribute("data-markdown-details-open"),
    );
  function Probe({
    activeOccurrence,
    searching = true,
  }: {
    activeOccurrence: number;
    searching?: boolean;
  }) {
    useThreadFindHighlights({
      container,
      query: searching ? "needle" : "",
      activeRowId: "row",
      activeOccurrence,
      onActiveRange: () => {},
    });
    return (
      <div data-timeline-row-id="row">
        <div data-thread-find-text>
          <MarkdownFindContext value={searching}>
            <ChatMarkdown
              cwd={undefined}
              text={[
                "Visible needle.",
                "<details><summary>Unrelated</summary><p>nothing here</p></details>",
                "<details><summary>Outer</summary><details><summary>Inner</summary><p>needle</p></details></details>",
              ].join("\n\n")}
            />
          </MarkdownFindContext>
        </div>
      </div>
    );
  }
  const frame = () =>
    act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  try {
    // Closed panels are unmounted until find starts, as in the app.
    await act(() => root.render(<Probe activeOccurrence={0} searching={false} />));
    expect(container.textContent).not.toContain("nothing here");
    await act(() => root.render(<Probe activeOccurrence={0} />));
    await frame();
    // Selecting the visible match opens nothing; the folded one is counted but not painted.
    expect(openStates()).toEqual(["false", "false", "false"]);
    expect(container.textContent).toContain("nothing here");
    expect(
      [...(highlights.get("t3-thread-find-active") ?? [])].map((range) => range.toString()),
    ).toEqual(["needle"]);
    expect(highlights.get("t3-thread-find")?.size).toBe(0);

    await act(() => root.render(<Probe activeOccurrence={1} />));
    await frame();
    await frame();
    // Stepping to the folded match opens its two ancestors, not the unrelated one.
    expect(openStates()).toEqual(["false", "true", "true"]);
    expect(highlights.get("t3-thread-find-active")?.size).toBe(1);
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows a closed diagram while later paragraphs stream and keeps it when the answer ends", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    const source = "```mermaid\ngraph TD; A-->B";
    const complete = source + "\n```\n\nThe next step";
    await getSyntaxHighlighterPromise("mermaid");
    const draw = async (text: string, isStreaming: boolean) =>
      act(async () =>
        root.render(<ChatMarkdown cwd={undefined} text={text} isStreaming={isStreaming} />),
      );
    const diagram = () => container.querySelector('svg[aria-label="Diagram"]');
    await draw(source, true);
    expect(diagram()).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("A-->B");
    await draw(complete, true);
    const rendered = diagram();
    expect(rendered).not.toBeNull();
    await draw(complete + " is ready.", false);
    expect(diagram()).toBe(rendered);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps Mermaid diagrams rendered until find selects a match in their source", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal("CSS", { highlights, escape: (value: string) => value });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  // Agents write the language in either case.
  const diagram = "```Mermaid\ngraph TD; Alpha-->Beta\n```";
  function Probe({ query }: { query: string }) {
    useThreadFindHighlights({
      container,
      query,
      activeRowId: "row",
      activeOccurrence: 0,
      onActiveRange: () => {},
    });
    return (
      <div data-timeline-row-id="row">
        <div data-thread-find-text>
          <MarkdownFindContext value={true}>
            <ChatMarkdown cwd={undefined} text={`Needle first.\n\n${diagram}\n\n${diagram}`} />
          </MarkdownFindContext>
        </div>
      </div>
    );
  }
  const frame = () =>
    act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const diagrams = () => container.querySelectorAll('svg[aria-label="Diagram"]').length;
  try {
    await act(() => root.render(<Probe query="Needle" />));
    await frame();
    expect(diagrams()).toBe(2);
    await act(() => root.render(<Probe query="Alpha" />));
    await frame();
    await frame();
    // Only the diagram holding the selected match switches to source.
    expect(diagrams()).toBe(1);
    expect(
      [...(highlights.get("t3-thread-find-active") ?? [])].map((range) => range.toString()),
    ).toEqual(["Alpha"]);
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  {
    text: "```mermaid\ngraph TD; SearchSourceAlpha-->B\n```",
    query: "SearchSourceAlpha",
    count: 1,
  },
  {
    text: "★ Insight ─────\nfirst line\nsecond line",
    query: "first line second",
    count: 0,
    lineBreaks: true,
  },
  { text: '```ts title="src/needle.ts"\nconst a = 1;\n```', query: "needle", count: 0 },
  { text: "```weirdlang\nconst a = 1;\n```", query: "weirdlang", count: 0 },
  { text: "Use $test-t3-app now", query: "T3 App Testing", count: 1 },
  { text: "`/tmp/file.ts:42`", query: "file.ts · L42", count: 1, user: true, lineBreaks: true },
  { text: "> [!NOTE]\n> Searchable alert", query: "Searchable alert", count: 1 },
  {
    text: "<details><summary>Folded</summary><p>Hidden needle</p></details>",
    query: "Hidden needle",
    count: 1,
  },
  { text: ARTIFACT_TEMPLATE_DIRECTIVE, query: "Hello World", count: 1, useTemplate: true },
  { text: ARTIFACT_TEMPLATE_DIRECTIVE, query: "Document template", count: 1, useTemplate: true },
  { text: ARTIFACT_TEMPLATE_DIRECTIVE, query: "World Document", count: 0, useTemplate: true },
  { text: ARTIFACT_TEMPLATE_DIRECTIVE, query: "Use template", count: 0, useTemplate: true },
])(
  "highlights the indexed occurrences of $query in $text",
  async ({ text, query, count, lineBreaks, user, useTemplate }) => {
    const skills = [{ name: "test-t3-app", displayName: "T3 App Testing" }];
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal(
      "Highlight",
      class extends Set<Range> {
        constructor(...ranges: Range[]) {
          super(ranges);
        }
      },
    );
    vi.stubGlobal("CSS", { highlights, escape: (value: string) => value });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    function Probe() {
      useThreadFindHighlights({
        container,
        query,
        activeRowId: "row",
        activeOccurrence: 0,
        onActiveRange: () => {},
      });
      return (
        <div data-timeline-row-id="row">
          <div data-thread-find-text>
            <MarkdownFindContext value={true}>
              <ChatMarkdown
                text={text}
                cwd={undefined}
                skills={skills}
                lineBreaks={lineBreaks ?? false}
                parseRawHtml={!user}
                onUseArtifactTemplate={useTemplate ? () => undefined : undefined}
              />
            </MarkdownFindContext>
          </div>
        </div>
      );
    }
    try {
      await act(() => root.render(<Probe />));
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      const ranges = [...highlights.values()].flatMap((value) => [...value]);
      expect(ranges.map((range) => range.toString())).toEqual(
        Array.from({ length: count }, () => query),
      );
      const segments =
        searchableMessageSegments(
          { role: user ? "user" : "assistant", text, streaming: false },
          undefined,
          skills,
        ) ?? [];
      expect(
        segments.reduce((sum, segment) => sum + countThreadSearchOccurrences(segment, query), 0),
      ).toBe(count);
    } finally {
      await act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("finds a formula by its source and the words after it in the order they are listed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const text =
    "With $E = mc^2$ and \\(\\sin x\\), mc is a word.\n\n$$\n\\frac{mc}{2}\n$$\n\nEnd mc";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await Promise.all([import("remark-math"), import("./chat/MathTypeset")]);
    await act(async () =>
      root.render(
        <div data-timeline-row-id="row">
          <div data-thread-find-text>
            <ChatMarkdown text={text} cwd={undefined} lineBreaks />
          </div>
        </div>,
      ),
    );
    expect(container.querySelectorAll(".katex")).toHaveLength(3);
    const segments =
      searchableMessageSegments({ role: "assistant", text, streaming: false }, undefined) ?? [];
    for (const query of ["mc", "E = mc^2", "frac", "sin", "x", "2", "$", "word", "e"]) {
      expect(collectThreadFindRanges(container, query)).toHaveLength(
        segments.reduce((sum, segment) => sum + countThreadSearchOccurrences(segment, query), 0),
      );
    }
    const [formula, word, , last] = collectThreadFindRanges(container, "mc");
    expect(formula!.range.cloneContents().querySelector(".katex")).not.toBeNull();
    expect(word!.range.startContainer.textContent).toContain("mc is a word");
    expect(last!.range.startContainer.textContent).toBe("End mc");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

describe("ChatMarkdown right-to-left text", () => {
  const directions = (text: string) => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ChatMarkdown cwd={undefined} text={text} />);
    return [...container.querySelectorAll("p, h2, ul, ol, li, blockquote, table, td")].map(
      (element) => `${element.localName}:${element.getAttribute("dir") ?? "-"}`,
    );
  };

  it("turns blocks that start with Hebrew or Arabic around, and only those", () => {
    expect(
      directions("## שלום\n\n`code` ואז טקסט\n\n- פריט\n  - פנימי\n\nEnglish with שלום\n\n- one"),
    ).toEqual(["h2:rtl", "p:rtl", "ul:rtl", "li:-", "ul:-", "li:-", "p:-", "ul:-", "li:-"]);
    expect(directions("> مرحبا\n>\n> English\n\n| اسم | n |\n|--|--|\n| ألف | 1 |")).toEqual([
      "blockquote:rtl",
      "p:-",
      "p:ltr",
      "table:rtl",
      "td:-",
      "td:-",
    ]);
  });

  it("turns around a Hebrew or Arabic block that only starts with a Latin name", () => {
    expect(
      directions(
        "## Codex עם ושילובים\n\n" +
          "**Claude Code** يدعم هذا الخيار الآن\n\n" +
          "- GitHub: אירוח קוד\n\n" +
          "https://example.com/a/b/c הוא קישור\n\n" +
          "The word سلام means peace\n\n- hello: مرحبا",
      ),
    ).toEqual(["h2:rtl", "p:rtl", "ul:rtl", "li:-", "p:rtl", "p:-", "ul:-", "li:-"]);
  });

  it("keeps a formula left to right inside right-to-left text", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const text = "שלום $a_1 + b_2$ עולם\n\n$$\n\\frac{a}{b}\n$$";
    try {
      await Promise.all([import("remark-math"), import("./chat/MathTypeset")]);
      await act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} />));
      const formulas = [...container.querySelectorAll(".katex")];
      expect(container.querySelector("p")!.dir).toBe("rtl");
      expect(formulas.map((formula) => formula.closest<HTMLElement>("[dir]")!.dir)).toEqual([
        "ltr",
        "ltr",
      ]);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("leaves other text without direction attributes", () => {
    expect(directions("Plain\n\n- one\n\n> 日本語").every((entry) => entry.endsWith(":-"))).toBe(
      true,
    );
  });
});

describe("ChatMarkdown heading ids", () => {
  it("never gives two headings the same id, even when a suffix matches another heading", () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        cwd="/tmp/project"
        parseRawHtml
        text={
          '## Setup\n\n## Setup\n\n## Setup-1\n\n<h2 id="install-1">Pinned</h2>\n\n## Install\n\n## Install'
        }
      />,
    );
    const ids = [...html.matchAll(/<h2 id="([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toEqual([
      "user-content-setup",
      "user-content-setup-1",
      "user-content-setup-1-1",
      "user-content-install-1",
      "user-content-install",
      "user-content-install-2",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("ChatMarkdown while an answer streams", () => {
  async function stream(text: string, onStep: (container: HTMLElement) => void) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await getSyntaxHighlighterPromise("ts");
      for (let end = 1; end <= text.length; end++) {
        await act(async () =>
          root.render(<ChatMarkdown cwd="/p" text={text.slice(0, end)} isStreaming lineBreaks />),
        );
        onStep(container);
      }
      await act(async () => root.render(<ChatMarkdown cwd="/p" text={text} lineBreaks />));
      onStep(container);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  }

  it("keeps finished blocks on screen when a heading holds code or repeats", async () => {
    const text = [
      "Intro.",
      "```ts\nconst a = 1;\n```",
      "## The `code` fix",
      "Text.",
      "## Same",
      "More.",
      "## Same",
      "<b>End</b>",
    ].join("\n\n");
    let settled: Element[] = [];
    await stream(text, (container) => {
      expect(settled.every((element) => element.isConnected)).toBe(true);
      settled = [...container.querySelector(".chat-markdown")!.children].slice(0, -1);
    });
    expect(settled.length).toBeGreaterThan(6);
  });

  it("shows a list after text, a link and a file path without half-written forms", async () => {
    const text = "Changed:\n- see [the docs](https://example.com/guide) and `src/read.ts:14` now";
    await stream(text, (container) => {
      expect(container.querySelector("h1, h2")).toBeNull();
      expect(container.textContent).not.toMatch(/https?:|[[\]`]/);
      const chip = container.querySelector("[data-markdown-file-link]");
      if (chip) expect(chip.textContent).toBe("read.ts · L14");
    });
  });

  it("scrolls to the second heading of a name although its blocks render apart", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    let target: Element | undefined;
    await stream("## Setup\n\nOne\n\n## Setup\n\n[second](#setup-1).", (container) => {
      const link = container.querySelector("a");
      if (!link) return;
      target = container.querySelectorAll("h2")[1]!;
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(target).toBeDefined();
    expect(scrollIntoView.mock.contexts.every((element) => element === target)).toBe(true);
  });
});

describe("ChatMarkdown in-page links", () => {
  it.each([true, false])(
    "scrolls a table-of-contents link to its heading without touching the URL (parseRawHtml=%s)",
    async (parseRawHtml) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const { createRoot } = await import("react-dom/client");
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      window.history.replaceState(null, "", "/#/env/thread");
      const scrollIntoView = vi.fn();
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
      try {
        await act(async () => {
          root.render(
            <ChatMarkdown
              cwd="/tmp/project"
              parseRawHtml={parseRawHtml}
              text={
                "- [Operating model](#1-operating-model)\n- [Missing](#nowhere)\n\n## 1. Operating model\n\n## 1. Operating model"
              }
            />,
          );
        });
        const headings = [...container.querySelectorAll("h2")];
        expect(headings.map((heading) => heading.id)).toEqual([
          "user-content-1-operating-model",
          "user-content-1-operating-model-1",
        ]);

        const [tocLink, missingLink] = [...container.querySelectorAll("a")];
        const click = () => new MouseEvent("click", { bubbles: true, cancelable: true });
        const tocClick = click();
        tocLink!.dispatchEvent(tocClick);
        expect(tocClick.defaultPrevented).toBe(true);
        expect(scrollIntoView.mock.contexts).toEqual([headings[0]]);

        const missingClick = click();
        missingLink!.dispatchEvent(missingClick);
        expect(missingClick.defaultPrevented).toBe(true);
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
        expect(window.location.hash).toBe("#/env/thread");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it("follows a link to a named anchor, and one back to the top", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      await act(async () => {
        root.render(
          <ChatMarkdown
            cwd="/tmp/project"
            text={
              '[Install](#install) [Top](#top) [Up](#)\n\n<a name="install"></a>\n## How to install it'
            }
          />,
        );
      });
      const [install, top, up] = [...container.querySelectorAll("a")];
      const click = () => new MouseEvent("click", { bubbles: true, cancelable: true });
      install!.dispatchEvent(click());
      top!.dispatchEvent(click());
      up!.dispatchEvent(click());
      const document_ = container.querySelector(".chat-markdown");
      expect(scrollIntoView.mock.contexts).toEqual([
        container.querySelector("a[name]"),
        document_,
        document_,
      ]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("ChatMarkdown fragment links across chats", () => {
  it("scrolls to the heading on screen, not to a hidden kept chat's copy", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    // jsdom has no checkVisibility; a [hidden] ancestor stands in for a hidden kept chat.
    const checkVisibility = vi.fn(function (this: Element) {
      return this.closest("[hidden]") === null;
    });
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      value: checkVisibility,
    });
    try {
      await act(async () => {
        root.render(
          <>
            <div hidden>
              <ChatMarkdown cwd="/tmp/project" text="## Target" />
            </div>
            <ChatMarkdown cwd="/tmp/project" text="## Target" />
            <ChatMarkdown cwd="/tmp/project" text="[Go](#target)" />
          </>,
        );
      });
      const [hiddenHeading, shownHeading] = [...container.querySelectorAll("h2")];
      expect(hiddenHeading!.id).toBe(shownHeading!.id);
      container
        .querySelector("a")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      // toBe, not toEqual: the two headings are structurally equal nodes.
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(shownHeading);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      Reflect.deleteProperty(Element.prototype, "checkVisibility");
    }
  });
});

it.each([true, false])(
  "copies HTML tables with Markdown as plain text (rich clipboard: %s)",
  async (rich) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writes: Array<Record<string, Blob>> = [];
    const write = vi.fn(async (items: Array<{ data: Record<string, Blob> }>) => {
      writes.push(items[0]!.data);
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: rich ? { write, writeText } : { writeText } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Blob>) {}
      },
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const readBlob = (blob: Blob) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("load", () => resolve(String(reader.result)), { once: true });
        reader.addEventListener("error", () => reject(reader.error), { once: true });
        reader.readAsText(blob);
      });
    const markdown = "| Check | Result |\n| --- | --- |\n| Focus | **Passed** |";
    try {
      await act(async () => root.render(<ChatMarkdown cwd="/repo" text={markdown} />));
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Copy table"]')!.click(),
      );
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (element) => element.textContent === "Copy table",
      );
      expect(item).toBeDefined();
      await act(async () => item!.click());
      if (rich) {
        expect(writeText).not.toHaveBeenCalled();
        expect(await readBlob(writes[0]!["text/plain"]!)).toBe(markdown);
        const html = await readBlob(writes[0]!["text/html"]!);
        const table = new DOMParser().parseFromString(html, "text/html").querySelector("table");
        expect(table?.rows[1]?.cells[1]?.textContent).toBe("Passed");
      } else {
        expect(writeText).toHaveBeenCalledWith(markdown);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each(["Markdown", "CSV"])(
  "shows clipboard failures when copying a table as %s",
  async (format) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard permission denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("copy-error");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ChatMarkdown
            cwd="/repo"
            text={"| Check | Result |\n| --- | --- |\n| Focus | Passed |"}
          />,
        ),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Copy table"]')!.click(),
      );
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (element) => element.textContent === `Copy as ${format}`,
      );
      expect(item).toBeDefined();
      await act(async () => item!.click());
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Focus"));
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Could not copy",
          description: "Clipboard permission denied",
        }),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  },
);

it("keeps a reader's selection and wrapping while a streaming table grows past 128 rows", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (size: number) => {
    const rows = Array.from({ length: size }, (_, index) => `| Item ${index} | ${index} |`);
    const text = ["| Name | Value |", "| --- | ---: |", ...rows].join("\n");
    return act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} isStreaming />));
  };
  try {
    await show(0);
    const wrap = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label$="table cells"]')!;
    const initial = wrap().getAttribute("aria-pressed");
    await act(async () => wrap().click());
    await show(12);
    const selection = document.getSelection()!;
    selection.selectAllChildren(container.querySelector("td")!);
    await show(128);
    expect(selection.toString()).toBe("Item 0");
    await show(129);
    expect(selection.toString()).toBe("Item 0");
    expect(wrap().getAttribute("aria-pressed")).not.toBe(initial);
    expect(container.querySelector("table")!.rows[129]!.textContent).toContain("Item 128");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("extends a long table in sections while selection, find and copy cover the entire table", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const header = "Trial results\n\n| Sample | Count |\n|---|---:|\n";
  const rows = Array.from({ length: 1025 }, (_, i) => `| **Row ${i + 1}** | ${i + 7} |`);
  const show = (size: number, isStreaming: boolean) =>
    act(async () =>
      root.render(
        <div data-timeline-row-id="answer">
          <div data-thread-find-text>
            <ChatMarkdown
              cwd={undefined}
              isStreaming={isStreaming}
              text={header + rows.slice(0, size).join("\n")}
            />
          </div>
        </div>,
      ),
    );
  try {
    await show(1024, true);
    const table = container.querySelector("table")!;
    const range = document.createRange();
    range.setStartBefore(table.rows[1]!);
    range.setEndAfter(table.rows[900]!);
    const selected = range.toString();
    await show(1025, true);
    await show(1025, false);
    expect(table.tBodies.length).toBeGreaterThan(1);
    expect(container.querySelectorAll("table")).toHaveLength(1);
    expect(range.toString()).toBe(selected);
    expect(selected).toContain("Row 900");
    expect(table.rows).toHaveLength(1026);
    expect(table.rows[1025]?.cells[1]?.style.textAlign).toBe("right");
    expect(table.rows[1025]?.querySelector("strong")?.textContent).toBe("Row 1025");
    expect(collectThreadFindRanges(container, "Row 1025")).toHaveLength(1);
    const csv = serializeTableElementToCsv(table).trim().split("\n");
    expect(csv).toHaveLength(1026);
    expect(csv[0]).toBe("Sample,Count");
    expect(csv.at(-1)).toBe("Row 1025,1031");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a long settled table without outer pipes, escaped cells and the paragraph after it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const rows = Array.from({ length: 280 }, (_, i) => `Trial ${i} | a\\|b`);
    const text = ["Results", "", "Trial | Value", "--- | ---", ...rows, "", "End."].join("\n");
    const show = (source: string, isStreaming = false) =>
      act(async () =>
        root.render(<ChatMarkdown cwd={undefined} text={source} isStreaming={isStreaming} />),
      );
    await show(text);
    const table = container.querySelector("table")!;
    await show(text.slice(0, text.lastIndexOf(" |")), true);
    expect(container.querySelector("table")).toBe(table);
    expect(table.rows[280]?.cells[0]?.textContent).toBe("Trial 279");
    await show(text);
    expect(table.rows).toHaveLength(281);
    expect(table.tBodies.length).toBeGreaterThan(1);
    expect(table.rows[280]?.cells[1]?.textContent).toBe("a|b");
    expect(container.querySelector("p:last-child")?.textContent).toBe("End.");
    await show(text.replace("\n\nEnd.", "\n1. list | item"));
    expect(container.querySelector("ol li")?.textContent).toBe("list | item");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("copies selections across split table sections as Markdown and HTML, merges exported tbodies, and handles table edge cases", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (source: string, isStreaming = false) =>
    act(async () =>
      root.render(<ChatMarkdown cwd={undefined} text={source} isStreaming={isStreaming} />),
    );
  try {
    const rows = Array.from({ length: 140 }, (_, i) => `| Row ${i + 1} | ${i + 1} |`);
    const tableMd = ["| Name | Value |", "| --- | ---: |", ...rows].join("\n");
    await show(tableMd);
    const table = container.querySelector("table")!;
    expect(table.tBodies.length).toBeGreaterThan(1);

    // Selecting across the 128-row tbody boundary must copy as a proper table, not mashed text.
    const range = document.createRange();
    range.setStartBefore(table.rows[128]!);
    range.setEndAfter(table.rows[130]!);
    const selection = { rangeCount: 1, getRangeAt: () => range } as unknown as Selection;
    const copied = chatMarkdownClipboardPayload(selection);
    expect(copied?.text).toBe(
      ["| Row 128 | 128 |", "| --- | ---: |", "| Row 129 | 129 |", "| Row 130 | 130 |"].join("\n"),
    );
    expect(copied?.html).toContain("<table");
    expect(copied?.html).toContain("</table>");

    // Exporting HTML merges split tbodies into one tbody for paste targets like spreadsheets.
    const exportedHtml = serializeTableElementToHtml(table);
    expect(exportedHtml.match(/<tbody>/g)).toHaveLength(1);
    expect(exportedHtml.match(/<tr>/g)).toHaveLength(141);

    // Edge cases: code fence, -/# rows, | inside code, checkbox cells, footnotes, external link defs.
    const withLinkDef = [
      "| Item | Note |",
      "| --- | --- |",
      ...Array.from({ length: 135 }, (_, i) =>
        i === 130 ? "| [ref link][r1] | `a \\| b` |" : `| -item ${i} | [x] #${i} |`,
      ),
      "",
      "[r1]: https://example.com/ref",
    ].join("\n");
    await show(withLinkDef);
    const link = container.querySelector<HTMLAnchorElement>('a[href="https://example.com/ref"]');
    expect(link?.textContent).toBe("ref link");
    expect(container.querySelectorAll("table tr")).toHaveLength(136);

    const cutByFence = [tableMd, "```ts", "const x = 1;", "```"].join("\n");
    await show(cutByFence);
    expect(container.querySelector("pre code")?.textContent).toContain("const x = 1;");
    expect(container.querySelectorAll("table tr")).toHaveLength(141);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("releases table column widths on collapse so a narrower chat can reflow", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown cwd="/repo" text={"| Check | Result |\n| --- | --- |\n| Focus | Passed |"} />,
      ),
    );
    const toggle = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label$="table cells"]')!;
    if (toggle().getAttribute("aria-pressed") === "true") await act(async () => toggle().click());
    const cells = Array.from(container.querySelectorAll("th, td"));
    cells.forEach((cell, index) =>
      vi
        .spyOn(cell, "getBoundingClientRect")
        .mockReturnValue({ width: index % 2 === 0 ? 420 : 460 } as DOMRect),
    );
    const headers = Array.from(container.querySelectorAll("th"));
    await act(async () => toggle().click());
    expect(headers.map((header) => header.style.minWidth)).toEqual(["420px", "460px"]);
    await act(async () => toggle().click());
    expect(headers.map((header) => header.style.minWidth)).toEqual(["", ""]);

    // On the next expansion the single-line cells no longer fit side by side.
    const table = container.querySelector("table")!;
    Object.defineProperty(table, "clientWidth", { value: 880 });
    Object.defineProperty(table.parentElement!, "clientWidth", { value: 440 });
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(headers.map((header) => header.style.minWidth)).toEqual(["", ""]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});

it("shows GitHub URL labels as chips and preserves authored link text and destinations", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const url = "https://github.com/owner/repo/pull/239";
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown cwd={undefined} text={`${url} [${url}](${url}) [release pr #239](${url})`} />,
      ),
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((link) => link.textContent)).toEqual([
      "owner/repo#239",
      "owner/repo#239",
      "release pr #239",
    ]);
    expect(links.map((link) => link.href)).toEqual([url, url, url]);
    expect(links.slice(0, 2).map((link) => link.dataset.markdownCopy)).toEqual([url, url]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

describe("ChatMarkdown emoji", () => {
  it.each([false, true])(
    "renders shortcodes in prose with raw html mode %j while preserving code",
    async (parseRawHtml) => {
      await import("@t3tools/shared/emojiMarkdown");
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <ChatMarkdown
              cwd={undefined}
              parseRawHtml={parseRawHtml}
              text={"great :tada: `:heart:`\n\n```\n:rocket:\n```"}
            />,
          ),
        );
        await act(async () => {});
        expect(container.querySelector("p")?.textContent).toBe("great 🎉 :heart:");
        expect(container.querySelector("p code")?.textContent).toBe(":heart:");
        expect(container.querySelector("pre")?.textContent).toContain(":rocket:");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );
  it("keeps task checkbox offsets correct after a shortcode", async () => {
    await import("@t3tools/shared/emojiMarkdown");
    const text = ":tada:\n\n- [ ] ship";
    const onTaskListChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ChatMarkdown cwd={undefined} text={text} onTaskListChange={onTaskListChange} />,
        ),
      );
      await act(async () => {});
      await act(async () =>
        container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(),
      );
      const change = onTaskListChange.mock.calls[0]?.[0];
      expect(change?.checked).toBe(true);
      expect(text.slice(change?.markerOffset, change?.markerOffset + 3)).toBe("[ ]");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

it.each([
  ["single line breaks", "One line\nand **bold over\ntwo lines**\nlast"],
  ["blank lines in a list item's code", "- Run:\n  ```ts\n  a\n\n\n  b\n  ```\n- two"],
  ["blank lines in quoted code", "> Look:\n>\n> ```\n> a\n>\n>\n> b\n> ```"],
  ["a fence inside a longer fence", "x\n\n````md\n```ts\na\n\n\nb\n```\n````\n\ny"],
  ["lists and code below a task", "- [x] done\n  - [ ] nested\n- [ ] open"],
  ["raised and lowered text", "10<sup>6</sup> of H<sub>2</sub>O"],
  ["an alert box", "> [!WARNING]\n> Careful\n> **now**"],
  ["a diagram", "Flow:\n\n```mermaid\ngraph TD\n  A --> B\n```\n\nDone."],
  [
    "the file names of code blocks",
    '```ts title="src/a b.ts"\na;\n```\n\n```text title="notes"\nb\n```',
  ],
  ["footnotes", "One[^1] and two[^big].\n\n[^1]: First.\n\n[^big]: Second with `code`."],
])("copies %s as they were written", async (_name, text) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await Promise.all(["ts", "text", "md", "mermaid"].map(getSyntaxHighlighterPromise));
    await act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} lineBreaks />));
    const selection = window.getSelection()!;
    selection.selectAllChildren(container.querySelector(".chat-markdown")!);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(text);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("tells files of one name apart by their folders in parentheses", () => {
  const html = renderToStaticMarkup(
    <ChatMarkdown
      cwd="/p"
      text="[page.tsx](app/(auth)/page.tsx) and [page.tsx](app/(shop)/page.tsx)"
    />,
  );
  expect(html).toContain("(auth)</");
  expect(html).toContain("(shop)</");
});

it("copies rich text that reads the same outside the app", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const text =
    "See `src/usage.ts:12` and [cfg.ts](src/cfg.ts), [page.tsx](/p/app/(auth)/page.tsx).\n\n- [x] done\n- [ ] open\n\n| a | b |\n|--|--:|\n| 1 | **2** |";
  try {
    await act(async () => root.render(<ChatMarkdown cwd="/p" text={text} />));
    window.getSelection()!.selectAllChildren(container.querySelector(".chat-markdown")!);
    const { html } = chatMarkdownClipboardPayload(window.getSelection()!)!;
    const copy = new DOMParser().parseFromString(html, "text/html");
    // A chip is a button or a link into this app, which a mail or a document cannot open.
    expect(copy.querySelector("button, a")).toBeNull();
    expect(copy.querySelector("p")!.textContent).toBe(
      "See src/usage.ts:12 and src/cfg.ts, /p/app/(auth)/page.tsx.",
    );
    expect([...copy.querySelectorAll("p code")].map((code) => code.textContent)).toEqual([
      "src/usage.ts:12",
      "src/cfg.ts",
      "/p/app/(auth)/page.tsx",
    ]);
    expect([...copy.querySelectorAll("li")].map((item) => item.textContent!.trim())).toEqual([
      "☑ done",
      "☐ open",
    ]);
    expect(copy.querySelector('[style*="overflow"]')).toBeNull();
    const cells = [...copy.querySelectorAll<HTMLElement>("td")];
    expect(cells.map((cell) => cell.style.borderStyle)).toEqual(["solid", "solid"]);
    expect(cells[1]!.style.textAlign).toBe("right");
    expect(cells[1]!.querySelector("strong")?.textContent).toBe("2");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("renders assistant inline values as prose and copies their authored markdown", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const paragraph = "At `` 54.5% `` use `lr=2.0e-6` and [see `8×B200`](https://example.com).";
  const text = `${paragraph}\n\n\`\`\`text\n54.5%\n\`\`\`\n\n<code>54.5%</code>`;
  const selection = window.getSelection()!;
  try {
    await getSyntaxHighlighterPromise("text");
    await act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} plainValues />));
    expect(container.querySelector("p")?.textContent).toBe(
      "At 54.5% use lr=2.0e-6 and see 8×B200.",
    );
    expect(
      [...container.querySelectorAll("code")].map((element) => element.textContent?.trim()),
    ).toEqual(["lr=2.0e-6", "54.5%", "54.5%"]);
    const range = document.createRange();
    range.selectNodeContents(container.querySelector("p")!);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(paragraph);

    await act(async () => root.render(<ChatMarkdown cwd={undefined} text={text} />));
    expect([...container.querySelectorAll("p code")].map((element) => element.textContent)).toEqual(
      ["54.5%", "lr=2.0e-6", "8×B200", "54.5%"],
    );
  } finally {
    selection.removeAllRanges();
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("quotes prose, one copy of the formula and the code without its controls", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const source = document.createElement("div");
  source.dataset.assistantCitationSource = "sample";
  document.body.append(source);
  const root = createRoot(source);
  try {
    await Promise.all([
      import("remark-math"),
      import("./chat/MathTypeset"),
      getSyntaxHighlighterPromise("ts"),
    ]);
    const text =
      'Read $x^2$.\nCheck `src/a.ts`\n\n```ts title="demo.ts"\nconst a = 1;\n\n  run(a);\n```\n\nDone.';
    await act(async () => root.render(<ChatMarkdown cwd="/sample" text={text} lineBreaks />));
    const selection = window.getSelection()!;
    selection.selectAllChildren(source);
    const captured = captureAssistantTextSelection(source, selection)!;
    expect(captured.selector.text).toBe(
      "Read x^2.\nCheck src/a.ts\nconst a = 1;\n\n  run(a);\nDone.",
    );
    const legacy = resolveAssistantCitationRange(source, {
      ...captured.selector,
      text: "Read x^2.\nCheck a.ts\nconst a = 1;\n\n  run(a);\nDone.",
    });
    expect(legacy?.startContainer).toBe(captured.range.startContainer);
    expect(legacy?.endContainer).toBe(captured.range.endContainer);
    const found = resolveAssistantCitationRange(source, captured.selector)!;
    expect(found.startContainer).toBe(captured.range.startContainer);
    expect(found.endContainer).toBe(captured.range.endContainer);
  } finally {
    await act(async () => root.unmount());
    source.remove();
    vi.unstubAllGlobals();
  }
});

it("quotes a selection in a drawn formula and returns to the visible equation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const source = document.createElement("div");
  source.dataset.assistantCitationSource = "sample";
  document.body.append(source);
  const root = createRoot(source);
  try {
    await Promise.all([import("remark-math"), import("./chat/MathTypeset")]);
    await act(async () =>
      root.render(<ChatMarkdown cwd="/sample" text="Speed $x^2 + y^2$ today." />),
    );
    const drawn = source.querySelector(".katex-html .mathnormal")!.firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(drawn, 0, drawn, 1);
    const quote = captureAssistantTextSelection(source, selection);
    expect(quote?.selector.text).toBe("x^2 + y^2");
    expect(resolveAssistantCitationRange(source, quote!.selector)?.intersectsNode(drawn)).toBe(
      true,
    );
    selection.setBaseAndExtent(drawn, 1, source.querySelector("p")!.firstChild!, 0);
    expect(captureAssistantTextSelection(source, selection)?.selector.text).toBe("Speed x^2 + y^2");
  } finally {
    await act(async () => root.unmount());
    source.remove();
    vi.unstubAllGlobals();
  }
});

it("leaves an equation out of a copy and quote ending just before its first glyph", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const source = document.body.appendChild(document.createElement("div"));
  source.dataset.assistantCitationSource = "sample";
  const root = createRoot(source);
  try {
    await Promise.all([import("remark-math"), import("./chat/MathTypeset")]);
    await act(async () => root.render(<ChatMarkdown cwd="/sample" text="Before $x$ after" />));
    const drawn = source.querySelector(".katex-html .mathnormal")!.firstChild!;
    const paragraph = source.querySelector("p")!;
    const selection = window.getSelection()!;
    const last = paragraph.lastChild!;
    selection.setBaseAndExtent(drawn, 1, last, last.textContent!.length);
    expect.soft(chatMarkdownClipboardPayload(selection)?.text).toBe("after");
    expect(captureAssistantTextSelection(source, selection)?.selector.text).toBe(" after");
    selection.setBaseAndExtent(drawn, 0, paragraph.firstChild!, 0);
    expect.soft(chatMarkdownClipboardPayload(selection)?.text).toBe("Before");
    expect(captureAssistantTextSelection(source, selection)?.selector.text).toBe("Before ");
  } finally {
    await act(async () => root.unmount());
    source.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps an emoji at the start of a link intact on the rich clipboard", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const label = "👩🏽‍💻 Guide";
    await act(async () =>
      root.render(<ChatMarkdown cwd={undefined} text={`[${label}](https://docs.test/guide)`} />),
    );
    const selection = window.getSelection()!;
    selection.selectAllChildren(host);
    const { html } = chatMarkdownClipboardPayload(selection)!;
    const pasted = new TextDecoder().decode(new TextEncoder().encode(html));
    expect(
      new DOMParser().parseFromString(pasted, "text/html").querySelector("a")?.textContent,
    ).toBe(label);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("reads escaped brackets in a link label literally beside real math", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await Promise.all([import("remark-math"), import("./chat/MathTypeset")]);
    const text = "Read [notes \\[v2\\]](https://docs.test/guide). Compare \\[x^2\\].";
    for (const isStreaming of [true, false]) {
      await act(async () =>
        root.render(<ChatMarkdown cwd={undefined} text={text} isStreaming={isStreaming} />),
      );
      const link = container.querySelector("a")!;
      expect(link.textContent).toBe("notes [v2]");
      expect(link.href).toBe("https://docs.test/guide");
      expect(container.querySelectorAll("[data-markdown-math]")).toHaveLength(1);
      const selection = window.getSelection()!;
      selection.selectAllChildren(container.querySelector(".chat-markdown")!);
      expect(chatMarkdownClipboardPayload(selection)?.text).toContain(
        "[notes [v2]](https://docs.test/guide)",
      );
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("renders complete math while leaving prices, shell variables and streaming partials as text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await import("remark-math");
    await import("./chat/MathTypeset");
    await act(async () => {
      root.render(
        <ChatMarkdown
          cwd={undefined}
          text={
            "Price $5 and $10. Set $HOME and $PATH. Inline $x^2$ and \\(y\\).\n\n$$\\frac{1}{2}$$\n\n\\[z+1\\]"
          }
        />,
      );
    });
    const formulas = [...container.querySelectorAll("[data-markdown-math]")];
    expect(formulas.map((node) => node.getAttribute("data-markdown-copy"))).toEqual([
      "$x^2$",
      "\\(y\\)",
      "$$\\frac{1}{2}$$",
      "\\[z+1\\]",
    ]);
    expect(formulas.every((node) => node.querySelector(".katex"))).toBe(true);
    const formulaText = formulas[0]!.querySelector(".katex-html")!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(formulaText);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("$x^2$");
    selection.removeAllRanges();
    expect(container.textContent).toContain("Price $5 and $10. Set $HOME and $PATH.");

    const shellMessage = 'hostname; echo "rc=$?"; type -a hostname; uname -n; echo "rc2=$?"';
    await act(async () => root.render(<ChatMarkdown cwd={undefined} text={shellMessage} />));
    expect(container.querySelector("[data-markdown-math]")).toBeNull();
    expect(container.textContent).toBe(shellMessage);
    expect(container.textContent?.match(/\$\?/g)).toHaveLength(2);

    for (const source of ["Run $(date) and $(whoami)", "${A}/x and ${B}/y"]) {
      await act(async () => root.render(<ChatMarkdown cwd={undefined} text={source} />));
      expect(container.querySelector("[data-markdown-math]")).toBeNull();
      expect(container.textContent).toBe(source);
    }

    await act(async () =>
      root.render(<ChatMarkdown cwd={undefined} text={"$x^2$ and $(a+b)^2$"} />),
    );
    expect(
      [...container.querySelectorAll("[data-markdown-math]")].map((node) =>
        node.getAttribute("data-markdown-copy"),
      ),
    ).toEqual(["$x^2$", "$(a+b)^2$"]);

    await act(async () =>
      root.render(<ChatMarkdown cwd={undefined} isStreaming text={"unfinished $$\\frac{1}"} />),
    );
    expect(container.querySelector("[data-markdown-math]")).toBeNull();
    expect(container.textContent).toContain("$$\\frac{1}");
    await act(async () =>
      root.render(<ChatMarkdown cwd={undefined} text={"$\\unknowncommand$"} />),
    );
    expect(container.querySelector("[data-markdown-math]")?.textContent).toBe("$\\unknowncommand$");
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows formulas and emoji at once when an answer comes back into view", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const text = "Area $x^2$ :tada:";
  const show = async (check: (container: HTMLElement) => void) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      // The first commit, before anything an effect asked for has loaded.
      flushSync(() => root.render(<ChatMarkdown cwd={undefined} text={text} />));
      check(container);
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector("[data-markdown-math]")).not.toBeNull();
    expect(container.textContent).toContain("🎉");
    await act(async () => root.unmount());
  };
  try {
    await show(() => {});
    await show((container) => {
      expect(container.querySelector("[data-markdown-math]")).not.toBeNull();
      expect(container.textContent).not.toContain("$");
      expect(container.textContent).toContain("🎉");
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("renders a missing model link as a named, inert chip through the markdown pipeline", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(() =>
      root.render(
        <ChatMarkdown
          cwd="/tmp/project"
          text="test [Muse Ember](t3-model://v1/gone/qwen%28openai%29)"
        />,
      ),
    );
    expect(container.textContent).toBe("test Muse Ember");
    expect(container.querySelector("a,button")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});

describe("createHighlightCacheKey", () => {
  it("gives different code different keys even when a 32-bit hash collides", () => {
    // "declinate" and "macallums" share an FNV-1a 32-bit hash and length.
    expect(createHighlightCacheKey("declinate", "ts", "pierre-dark")).not.toBe(
      createHighlightCacheKey("macallums", "ts", "pierre-dark"),
    );
  });

  it("keeps a language containing a colon apart from the theme and code", () => {
    expect(createHighlightCacheKey("b:c", "a", "pierre-dark")).not.toBe(
      createHighlightCacheKey("c", "a:b", "pierre-dark"),
    );
  });
});

it("defers streaming markdown re-parses during urgent commits and flushes settled text synchronously", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let update: ((next: { text: string; isStreaming: boolean }) => void) | null = null;

  function Harness() {
    const [state, setState] = useState({ text: "Initial chunk", isStreaming: true });
    update = setState;
    return <ChatMarkdown cwd={undefined} text={state.text} isStreaming={state.isStreaming} />;
  }

  try {
    await act(async () => {
      root.render(<Harness />);
    });
    expect(container.textContent).toContain("Initial chunk");

    // An urgent synchronous update while streaming must not block on re-parsing the new chunk.
    flushSync(() => {
      update!({ text: "Initial chunk plus streaming delta", isStreaming: true });
    });
    expect(container.textContent).not.toContain("streaming delta");

    // The deferred render catches up cleanly once urgent work yields.
    await act(async () => {});
    expect(container.textContent).toContain("streaming delta");

    // Settling (isStreaming: false) commits final text synchronously with no deferred lag.
    flushSync(() => {
      update!({ text: "Final settled answer", isStreaming: false });
    });
    expect(container.textContent).toContain("Final settled answer");
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});

it("keeps the punctuation after a file chip on the chip's line", () => {
  const text = (value: string) => ({ type: "text", value });
  const link = { type: "element", tagName: "a", children: [text("layout.ts")] };
  const paragraph = {
    type: "element",
    tagName: "p",
    children: [text("See "), link, text(", then "), { ...link }, text(" runs.")],
  };
  rehypeKeepTrailingPunctuation()({ type: "root", children: [paragraph] });
  expect(paragraph.children).toEqual([
    text("See "),
    {
      type: "element",
      tagName: "span",
      properties: { className: ["chat-markdown-tail"] },
      children: [link, text(",")],
    },
    text(" then "),
    link,
    text(" runs."),
  ]);
});

it("keeps generated file and web chips private with the original links and copy text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const url = "https://github.com/zuqowner/zuqrepo/pull/239";
  const site = "https://zuqsite.invalid/team";
  const text = [
    url,
    site,
    "[Source](/repo/zuqfolder/zuqfile.ts)",
    '```ts title="src/zuqtitle.ts"\nconst x = 1;\n```',
  ].join("\n\n");
  try {
    privacy.hidden = true;
    await act(async () => root.render(<ChatMarkdown cwd="/repo" text={text} />));
    expect(container.textContent).not.toMatch(/zuq/i);
    expect(container.querySelector('[aria-label*="zuq" i]')).toBeNull();
    expect(container.querySelector<HTMLAnchorElement>("a")!.href).toBe(url);
    expect(container.querySelector<HTMLAnchorElement>("a")!.dataset.markdownCopy).toBe(url);
    expect(
      container.querySelector("[data-markdown-file-link]")?.getAttribute("data-markdown-copy"),
    ).toContain("zuqfile.ts");
  } finally {
    privacy.hidden = false;
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

describe("selections and file locations in rendered answers", () => {
  const show = async (text: string, props: { isStreaming?: boolean } = {}) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <div data-timeline-row-id="row">
          <div data-thread-find-text>
            <ChatMarkdown cwd="/sample" plainValues lineBreaks text={text} {...props} />
          </div>
        </div>,
      ),
    );
    const close = async () => {
      window.getSelection()!.removeAllRanges();
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    };
    return { host, close };
  };
  const chips = (host: HTMLElement) =>
    [...host.querySelectorAll("[data-markdown-file-link]")].map((chip) => chip.textContent);

  it("tells two files of the same name apart, as it does for inline code", async () => {
    const { host, close } = await show(
      "Compare apps/web/src/index.ts:12 and apps/server/src/index.ts:3 now.",
    );
    try {
      expect(chips(host)).toEqual(["index.ts · web/src · L12", "index.ts · server/src · L3"]);
    } finally {
      await close();
    }
  });

  it("does not link the tail of a path whose folder has two spaces", async () => {
    const { host, close } = await show("Open /Users/me/My Cool Project/src/a.ts:12 first.");
    try {
      expect(chips(host)).toEqual([]);
    } finally {
      await close();
    }
  });

  it("links a location at the end of a finished paragraph while the answer goes on", async () => {
    const { host, close } = await show(
      "The bug is in src/deep/a.ts:12\n\n- src/one.ts:3\n- src/two.ts:4\n\nLater words follow here.",
      { isStreaming: true },
    );
    try {
      expect(chips(host)).toEqual(["a.ts · L12", "one.ts · L3", "two.ts · L4"]);
    } finally {
      await close();
    }
  });

  it("links locations in formatted prose without nesting links or changing commands", async () => {
    const command = "./node_modules/.bin/vitest src/foo.test.ts:12";
    const { host, close } = await show(
      [
        "## Check src/start.ts:12:",
        "Read **src/next.kt:12-20**、src/third.py:5。",
        "| Location |\n|---|\n| src/end.go:15 |",
        "`" + command + "` [**src/file.ts:3**](https://example.test)",
        "~~~ts\nsrc/example.ts:2\n~~~",
      ].join("\n\n"),
    );
    try {
      expect(chips(host)).toEqual([
        "start.ts · L12",
        "next.kt · L12–20",
        "third.py · L5",
        "end.go · L15",
      ]);
      expect(host.textContent).toContain(command);
      expect(host.querySelector("a [data-markdown-file-link]")).toBeNull();
    } finally {
      await close();
    }
  });

  it("defers only the unfinished location at the very end", async () => {
    const { host, close } = await show(
      "Read `src/first.ts:12`\n\n- src/middle.ts:13\n- src/last.ts:1",
      { isStreaming: true },
    );
    try {
      expect(chips(host)).toEqual(["first.ts · L12", "middle.ts · L13"]);
    } finally {
      await close();
    }
  });

  it("disambiguates prose beside inline code but ignores a duplicate inside a fence", async () => {
    const { host, close } = await show(
      "Open src/web/index.ts:7 and `src/api/index.ts:4` plus src/web/main.ts:5.\n\n```text\nsrc/api/main.ts:3\n```",
    );
    try {
      expect(chips(host)).toEqual([
        "index.ts · src/web · L7",
        "index.ts · src/api · L4",
        "main.ts · L5",
      ]);
    } finally {
      await close();
    }
  });
  it("pastes file locations from a table as paths in every text format", async () => {
    const { host, close } = await show(
      "| File |\n| --- |\n| src/main.ts:12 |\n| `test/main.ts:6` |",
    );
    try {
      const table = host.querySelector("table")!;
      expect(serializeTableElementToCsv(table)).toBe("File\nsrc/main.ts:12\ntest/main.ts:6");
      const html = new DOMParser().parseFromString(serializeTableElementToHtml(table), "text/html");
      expect([...html.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
        "src/main.ts:12",
        "test/main.ts:6",
      ]);
      const aligned = serializeTableElementForChat(table).text;
      expect(aligned).toContain("src/main.ts:12");
      expect(aligned).toContain("test/main.ts:6");
    } finally {
      await close();
    }
  });

  it("quotes and copies a chip with its written path even when only the label was selected", async () => {
    const path = "src/deep/a.ts:12-20";
    for (const text of [path, "`" + path + "`"]) {
      const { host, close } = await show("Before " + text + " afterwards.");
      try {
        host.dataset.assistantCitationSource = "source";
        const chip = host.querySelector("[data-markdown-file-link]")!;
        const label = chip.querySelector('[data-slot="context-chip-label"]') ?? chip;
        const selection = window.getSelection()!;
        selection.selectAllChildren(label);
        const copy = chatMarkdownClipboardPayload(selection)!;
        expect(copy.text).toBe(text);
        expect(new DOMParser().parseFromString(copy.html, "text/html").body.textContent).toBe(path);
        const quote = captureAssistantTextSelection(host, selection)!.selector;
        expect(quote.text).toBe(path);
        expect(resolveAssistantCitationRange(host, quote)?.toString()).toBe(chip.textContent);
      } finally {
        await close();
      }
    }
  });

  it("resolves the written paths and the short labels older quotes saved", async () => {
    const text = "Compare apps/web/src/index.ts:12 and apps/server/src/index.ts:3 now.";
    const { host, close } = await show(text);
    try {
      host.dataset.assistantCitationSource = "source";
      const selection = window.getSelection()!;
      selection.selectAllChildren(host.querySelector("p")!);
      expect(captureAssistantTextSelection(host, selection)?.selector.text).toBe(text);
      const displayed = host.querySelector("p")!.textContent!;
      for (const previous of [text, displayed, "Compare index.ts · L12 and index.ts · L3 now."]) {
        const range = resolveAssistantCitationRange(host, {
          text: previous,
          start: 0,
          end: previous.length,
          prefix: "",
          suffix: "",
        });
        expect(range?.toString()).toBe(displayed);
      }
    } finally {
      await close();
    }
  });
  it("finds older quotes mixing an unshortened sentence and a backtick label", async () => {
    const { host, close } = await show("See src/deep/a.ts:3 then `src/deep/b.ts:12`.");
    try {
      const previous = "See src/deep/a.ts:3 then b.ts · L12.";
      expect(
        resolveAssistantCitationRange(host, {
          text: previous,
          start: 0,
          end: previous.length,
          prefix: "",
          suffix: "",
        })?.toString(),
      ).toBe(host.querySelector("p")!.textContent);
    } finally {
      await close();
    }
  });

  it("leaves out a chip when the drag stops just before its first letter", async () => {
    const { host, close } = await show("See src/deep/a.ts:3 please.");
    try {
      const selection = window.getSelection()!;
      selection.setBaseAndExtent(
        host.querySelector("p")!.firstChild!,
        0,
        host.querySelector('[data-slot="context-chip-label"]')!.firstChild!,
        0,
      );
      expect(chatMarkdownClipboardPayload(selection)?.text).toBe("See");
    } finally {
      await close();
    }
  });

  it("marks every match that Find counts in a sentence with a file location", async () => {
    const text = "The bug is in src/deep/a.ts:12 and src/deep/b.ts:40.";
    const { host, close } = await show(text);
    try {
      const segments =
        searchableMessageSegments({ role: "assistant", text, streaming: false }, "/sample") ?? [];
      for (const query of ["src/deep", "deep", "a.ts:12", "L12"])
        expect([query, collectThreadFindRanges(host, query).length]).toEqual([
          query,
          segments.reduce((sum, part) => sum + countThreadSearchOccurrences(part, query), 0),
        ]);
    } finally {
      await close();
    }
  });

  it("finds the written location or its visible label only once per chip", async () => {
    const text =
      "Try **src/deep/a.ts:12** and `src/deep/b.ts:12`.\n\n~~~console\n\u001b[31mFAIL\u001b[0m\n~~~";
    const { host, close } = await show(text);
    try {
      const segments =
        searchableMessageSegments({ role: "assistant", text, streaming: false }, "/sample") ?? [];
      for (const [query, count] of [
        ["src/deep", 2],
        ["deep", 2],
        ["a.ts:12", 1],
        ["a.ts", 1],
        ["L12", 2],
        ["12", 2],
        ["FAIL", 1],
        ["31m", 0],
        ["Try a.ts · L12 and b.ts", 1],
      ] as const) {
        const ranges = collectThreadFindRanges(host, query);
        expect(ranges, query).toHaveLength(count);
        expect(
          segments.reduce((sum, part) => sum + countThreadSearchOccurrences(part, query), 0),
          query,
        ).toBe(count);
        if (query === "src/deep")
          expect(ranges.map(({ range }) => range.toString())).toEqual(["a.ts · L12", "b.ts · L12"]);
      }
    } finally {
      await close();
    }
  });
  it.each(["two beta", "child two"])(
    "triple-clicks a loose list without taking the next paragraph (%s)",
    async (item) => {
      const { host, close } = await show(
        "- one alpha\n- two beta\n- three gamma\n\n- [ ] parent\n  - child one\n  - child two\n- [x] done",
      );
      try {
        const all = Array.from(host.querySelectorAll("li,p"));
        const first = all.find((e) => e.firstChild?.nodeValue === item)!;
        const next = Array.from(host.querySelectorAll("li > p")).find(
          (p) => p.textContent?.trim() === (item === "child two" ? "done" : "three gamma"),
        )!;
        const selection = window.getSelection()!;
        selection.setBaseAndExtent(first.firstChild!, 0, next, 0);
        expect(chatMarkdownClipboardPayload(selection)?.text).toBe("- " + item);
      } finally {
        await close();
      }
    },
  );

  // Chrome ends a triple-click at the start of the next block.
  it.each([
    ["two", "- two"],
    ["child two", "- child two"],
  ])("copies only the item a triple-click selects (%s)", async (item, copied) => {
    const { host, close } = await show(
      "- one\n- two\n- three\n\n1. first\n\n- [ ] parent\n  - child one\n  - child two\n- [x] done",
    );
    try {
      const nodes: Text[] = [];
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        if (node.textContent!.trim()) nodes.push(node as Text);
      const at = nodes.findIndex((node) => node.data.trim() === item);
      const selection = window.getSelection()!;
      selection.setBaseAndExtent(nodes[at]!, 0, nodes[at + 1]!.parentElement!, 0);
      expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copied);
    } finally {
      await close();
    }
  });
});
