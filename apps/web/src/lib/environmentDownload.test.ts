import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { downloadBlob } from "./environmentDownload";

describe("downloadBlob", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sanitizes bidi overrides and path separators from the download filename", () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const anchor = {
      href: "",
      download: "",
      click: vi.fn(),
    } as unknown as HTMLAnchorElement;
    vi.stubGlobal("document", { createElement: vi.fn(() => anchor) });

    downloadBlob(new Blob(["hi"]), "../../invoice_\u202efdp.sh");

    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.download).not.toContain("\u202e");
    expect(anchor.download).not.toContain("/");
    expect(anchor.download).toBe(".._.._invoice__fdp.sh");
  });
});
