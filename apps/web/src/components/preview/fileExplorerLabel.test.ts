import { describe, expect, it } from "vite-plus/test";
import type { ExecutionEnvironmentPlatformOs, FileManagerRevealKind } from "@t3tools/contracts";
import {
  revealInFileExplorerLabel,
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "./fileExplorerLabel";

describe("revealInFileExplorerLabel", () => {
  it("returns Finder label for mac platform strings", () => {
    expect(revealInFileExplorerLabel("MacIntel")).toBe("Reveal in Finder");
    expect(revealInFileExplorerLabel("macOS")).toBe("Reveal in Finder");
    expect(revealInFileExplorerLabel("MAC")).toBe("Reveal in Finder");
    expect(revealInFileExplorerLabel("MacBook Pro")).toBe("Reveal in Finder");
  });

  it("returns File Explorer label for windows platform strings", () => {
    expect(revealInFileExplorerLabel("Win32")).toBe("Reveal in File Explorer");
    expect(revealInFileExplorerLabel("Windows")).toBe("Reveal in File Explorer");
    expect(revealInFileExplorerLabel("win64")).toBe("Reveal in File Explorer");
  });

  it("returns Files label for other platform strings", () => {
    expect(revealInFileExplorerLabel("Linux x86_64")).toBe("Reveal in Files");
    expect(revealInFileExplorerLabel("Android")).toBe("Reveal in Files");
    expect(revealInFileExplorerLabel("iPhone")).toBe("Reveal in Files");
    expect(revealInFileExplorerLabel("")).toBe("Reveal in Files");
    expect(revealInFileExplorerLabel("unknown")).toBe("Reveal in Files");
  });

  it("is case-insensitive", () => {
    expect(revealInFileExplorerLabel("MACINTEL")).toBe("Reveal in Finder");
    expect(revealInFileExplorerLabel("WINDOWS")).toBe("Reveal in File Explorer");
  });
});

describe("revealInFileExplorerLabelForOs", () => {
  it("returns Finder label for darwin", () => {
    expect(revealInFileExplorerLabelForOs("darwin")).toBe("Reveal in Finder");
  });

  it("returns File Explorer label for windows", () => {
    expect(revealInFileExplorerLabelForOs("windows")).toBe("Reveal in File Explorer");
  });

  it("returns Files label for linux", () => {
    expect(revealInFileExplorerLabelForOs("linux")).toBe("Reveal in Files");
  });

  it("returns Files label for unknown", () => {
    expect(revealInFileExplorerLabelForOs("unknown")).toBe("Reveal in Files");
  });
});

describe("revealInFileExplorerLabelForKind", () => {
  it("returns Finder label for finder kind", () => {
    expect(revealInFileExplorerLabelForKind("finder")).toBe("Reveal in Finder");
  });

  it("returns File Explorer label for file-explorer kind", () => {
    expect(revealInFileExplorerLabelForKind("file-explorer")).toBe("Reveal in File Explorer");
  });

  it("returns Files label for files kind", () => {
    expect(revealInFileExplorerLabelForKind("files")).toBe("Reveal in Files");
  });
});
