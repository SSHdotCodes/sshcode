// @vitest-environment jsdom
import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { STATUS_CROSSFADE_EXIT_MS } from "../StatusCrossfade";
import {
  ImageGenerationCard,
  ResearchCard,
  SubagentCard,
  SubagentInlinePanel,
} from "./SubagentCard";
import { MarkdownToggledSectionsContext } from "./markdownFindContext";
import { SubagentTeamRow } from "./SubagentTeamRow";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const baseProps = {
  title: "Investigate layout",
  detail: "Checking styles",
  provider: undefined,
  modelLabel: "Claude Sonnet",
  elapsed: "4s",
  threadId: ThreadId.make("sub-1"),
  onOpenThread: () => {},
  itemType: "subagent" as const,
};

it("shows a paused plan and local reset time without a working indicator or elapsed time", async () => {
  const resetAt = new Date(2026, 11, 20, 3, 5).toISOString();
  await act(async () => {
    root.render(
      <SubagentCard
        {...baseProps}
        status="running"
        statusLabel="Running"
        usageLimitPause={{ resetAt, planName: "Pro" }}
      />,
    );
  });
  expect(container.textContent?.replace(/\s/gu, " ")).toContain(
    "Paused · Pro limit · resumes 3:05 AM",
  );
  expect(container.textContent).not.toContain("4s");
  expect(container.textContent).not.toContain("Running");
  expect(container.querySelector('[class*="animate-status-pulse"]')).toBeNull();
});

it("tags a model that Auto picked, on both kinds of card", async () => {
  const words = () => [...container.querySelectorAll("span")].map((span) => span.textContent);
  const card = { ...baseProps, status: "running", statusLabel: "Running" } as const;
  await act(async () => root.render(<SubagentCard {...card} />));
  expect(words()).not.toContain("Auto");
  await act(async () => root.render(<SubagentCard {...card} autoPicked />));
  expect(words()).toContain("Auto");
  await act(async () =>
    root.render(
      <ResearchCard
        {...card}
        autoPicked
        progress={null}
        preview={null}
        failure={null}
        sources={{ sites: [], pages: 0 }}
        onOpenSource={() => {}}
      />,
    ),
  );
  expect(words()).toContain("Auto");
});

describe("SubagentCard status crossfade", () => {
  it("does not crossfade on initial render, then crossfades live Running -> Completed and Failed transitions", async () => {
    vi.useFakeTimers();

    await act(async () => {
      root.render(<SubagentCard {...baseProps} status="running" statusLabel="Running" />);
    });
    expect(container.querySelector("[data-status-crossfade-out]")).toBeNull();
    expect(container.querySelector("[data-status-crossfade-in]")).toBeNull();

    await act(async () => {
      root.render(<SubagentCard {...baseProps} status="completed" statusLabel="Completed" />);
    });
    const outgoingCompleted = container.querySelector("[data-status-crossfade-out]");
    const incomingCompleted = container.querySelector("[data-status-crossfade-in]");
    expect(outgoingCompleted?.textContent).toBe("Running");
    expect(outgoingCompleted?.innerHTML).toContain("text-info-foreground");
    expect(incomingCompleted?.textContent).toBe("Completed");
    expect(incomingCompleted?.innerHTML).toContain("text-success-foreground");

    await act(async () => {
      vi.advanceTimersByTime(STATUS_CROSSFADE_EXIT_MS);
    });
    expect(container.querySelector("[data-status-crossfade-out]")).toBeNull();

    await act(async () => {
      root.render(<SubagentCard {...baseProps} status="failed" statusLabel="Failed" />);
    });
    const outgoingFailed = container.querySelector("[data-status-crossfade-out]");
    const incomingFailed = container.querySelector("[data-status-crossfade-in]");
    expect(outgoingFailed?.textContent).toBe("Completed");
    expect(incomingFailed?.textContent).toBe("Failed");
    expect(incomingFailed?.innerHTML).toContain("text-destructive");
  });
});

it("marks a picture run that failed after its first try as failed", async () => {
  const show = (status: "completed" | "failed") =>
    act(async () =>
      root.render(
        <ImageGenerationCard
          {...baseProps}
          key={status}
          status={status}
          imageCount={2}
          images=""
        />,
      ),
    );
  await show("completed");
  expect(container.textContent).toContain("Image ready");
  expect(container.innerHTML).toContain("bg-success");
  await show("failed");
  expect(container.textContent).toContain("Failed");
  expect(container.innerHTML).toContain("bg-destructive");
  expect(container.innerHTML).not.toMatch(/(bg|text)-success/);
});

describe("ResearchCard", () => {
  const research = {
    title: "X API pricing",
    modelLabel: "Haiku 5.5",
    elapsed: "1m 4s",
    threadId: ThreadId.make("research-1"),
    onOpenThread: () => {},
    failure: null,
  };

  it("shows what it is reading while it works", async () => {
    await act(async () => {
      root.render(
        <ResearchCard
          {...research}
          status="running"
          statusLabel="Researching…"
          progress="Reading docs.x.com pricing"
          preview={null}
          sources={{ sites: [], pages: 0 }}
          onOpenSource={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain("Researching…");
    expect(container.textContent).toContain("Reading docs.x.com pricing");
    expect(container.querySelector('[aria-label="Sources"]')).toBeNull();
  });

  it("shows the report's opening and its sites once done, and opens a site on click", async () => {
    const onOpenSource = vi.fn();
    const onOpenThread = vi.fn();
    const sites = ["a.com", "b.com", "c.com", "d.com", "e.com", "f.com"].map((site) => ({
      site,
      url: `https://${site}/page`,
    }));
    await act(async () => {
      root.render(
        <ResearchCard
          {...research}
          onOpenThread={onOpenThread}
          status="completed"
          statusLabel="Research done"
          progress={null}
          preview="Full-archive search is on pay-per-use."
          sources={{ sites, pages: 9 }}
          onOpenSource={onOpenSource}
        />,
      );
    });
    expect(container.textContent).toContain("Research done");
    expect(container.textContent).toContain("Haiku 5.5 · 9 pages");
    expect(container.textContent).toContain("Full-archive search is on pay-per-use.");
    const chips = container.querySelectorAll('[aria-label="Sources"] a');
    expect([...chips].map((chip) => chip.textContent)).toEqual([
      "a.com",
      "b.com",
      "c.com",
      "d.com",
    ]);
    expect(container.textContent).toContain("+2");
    await act(async () => (chips[1] as HTMLAnchorElement).click());
    expect(onOpenSource).toHaveBeenCalledWith("https://b.com/page", expect.anything());
    expect(onOpenThread).not.toHaveBeenCalled();
    await act(async () =>
      (
        container.querySelector('button[aria-label="Open X API pricing"]') as HTMLButtonElement
      ).click(),
    );
    expect(onOpenThread).toHaveBeenCalledWith("research-1");
  });
});

describe("a harness's own subagent", () => {
  it("opens in place to show its task and latest output, since it has no chat", async () => {
    await act(async () => {
      root.render(
        <SubagentCard
          {...baseProps}
          title="general"
          threadId={null}
          status="running"
          statusLabel="Running"
          detail="scanning arXiv listings"
          inline={{ prompt: "Research fresh preprints.", output: "scanning arXiv listings" }}
        />,
      );
    });
    const toggle = container.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("Research fresh preprints.");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Task");
    expect(container.textContent).toContain("Research fresh preprints.");
    expect(container.textContent).toContain("Latest output");

    await act(async () => {
      root.render(
        <SubagentCard
          {...baseProps}
          title="general"
          threadId={null}
          status="failed"
          statusLabel="Failed"
          detail="model overloaded"
          detailEntryId="overloaded"
          inline={{ prompt: "Research fresh preprints.", output: "model overloaded" }}
        />,
      );
    });
    expect(container.textContent).toContain("Error");
    expect(container.textContent).toContain("model overloaded");
    expect(container.textContent?.match(/model overloaded/g)).toHaveLength(1);
    expect(container.querySelector('[data-thread-find-entry="overloaded"]')?.textContent).toBe(
      "model overloaded",
    );
    await act(async () => toggle.click());
    expect(container.textContent?.match(/model overloaded/g)).toHaveLength(1);
  });

  it.each(["cancelled", "idle"] as const)(
    "does not say more is coming from a subagent that is %s",
    async (status) => {
      await act(async () =>
        root.render(
          <SubagentInlinePanel details={{ prompt: "Look", output: null }} status={status} />,
        ),
      );
      expect(container.textContent).toContain("It left no output.");
      expect(container.textContent).not.toContain("Nothing yet.");
    },
  );

  it("opens in place from its line in a team too", async () => {
    await act(async () => {
      root.render(
        <SubagentTeamRow
          title="general"
          line={{ lead: null, tone: "plain", detail: "scanning arXiv listings" }}
          status="running"
          statusLabel="Running"
          model={null}
          driver={ProviderDriverKind.make("claudeAgent")}
          provider={undefined}
          facts=""
          elapsed="4s"
          threadId={null}
          onOpenThread={() => {}}
          inline={{ prompt: "Research fresh preprints.", output: "scanning arXiv listings" }}
          trailing={null}
        >
          {null}
        </SubagentTeamRow>,
      );
    });
    const toggle = container.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(container.textContent).not.toContain("Research fresh preprints.");
    await act(async () => toggle.click());
    expect(container.textContent).toContain("Research fresh preprints.");
    await act(async () => toggle.click());
    expect(container.textContent).not.toContain("Research fresh preprints.");
  });

  it("shows a failed team's error once, including when its output is open", async () => {
    const error = "Could not run the check.";
    await act(async () => {
      root.render(
        <SubagentTeamRow
          title="Inspect"
          line={{ lead: "Failed", tone: "failed", detail: error }}
          status="failed"
          statusLabel="Failed"
          model={null}
          driver={ProviderDriverKind.make("claudeAgent")}
          provider={undefined}
          facts=""
          elapsed="4s"
          threadId={null}
          onOpenThread={() => {}}
          inline={{ prompt: "Check it.", output: error }}
          trailing={null}
        >
          {null}
        </SubagentTeamRow>,
      );
    });
    const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => toggle.click());
    expect(container.textContent).toContain("Failed");
    expect(container.textContent?.split(error)).toHaveLength(2);
    await act(async () => toggle.click());
    expect(container.textContent).toContain(error);
  });

  it("is still open after its row scrolled away and came back", async () => {
    const openedRows = new Set<string>();
    const show = (id: string) =>
      act(async () =>
        root.render(
          <MarkdownToggledSectionsContext value={openedRows}>
            <SubagentCard
              {...baseProps}
              key={id}
              threadId={null}
              status="completed"
              statusLabel="Finished"
              inline={{ id, prompt: "Research fresh preprints.", output: "Three new ones." }}
            />
          </MarkdownToggledSectionsContext>,
        ),
      );
    const toggle = () => container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await show("one");
    await act(async () => toggle().click());
    await show("two");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await show("one");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Three new ones.");
  });

  it("stays a plain row when there is nothing to show", async () => {
    await act(async () => {
      root.render(
        <SubagentCard
          {...baseProps}
          threadId={null}
          status="running"
          statusLabel="Running"
          inline={{ prompt: null, output: null }}
        />,
      );
    });
    expect(container.querySelector("button")).toBeNull();
  });
});
