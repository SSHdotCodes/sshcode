import { officialAcpRegistryIconUrlForAgentId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { AcpRegistryAgentIcon } from "./AcpRegistryIcon";

describe("AcpRegistryAgentIcon", () => {
  it("draws MiniMax's logo instead of MiniMax Code's letter glyph", () => {
    const markup = renderToStaticMarkup(
      <AcpRegistryAgentIcon icon={officialAcpRegistryIconUrlForAgentId("minimax-code")} />,
    );
    // MiniMax's waveform path, drawn inline; no registry image or ACP fallback glyph.
    expect(markup).toContain('d="M16.278 2c');
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("acp-icon-fallback");
  });

  it("keeps the registry glyph for other agents", () => {
    const markup = renderToStaticMarkup(
      <AcpRegistryAgentIcon icon={officialAcpRegistryIconUrlForAgentId("mistral-vibe")} />,
    );
    expect(markup).not.toContain('d="M16.278 2c');
    expect(markup).toContain("acp-icon-fallback");
  });
});
