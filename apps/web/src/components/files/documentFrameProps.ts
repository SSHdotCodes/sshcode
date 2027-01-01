import { AGENT_PAGE_FRAME_NAME } from "@t3tools/shared/htmlRender";

const PDF_VIEWER_FRAGMENT = "#toolbar=0&view=FitH";

export function documentFrameProps(
  src: string,
  kind: "pdf" | "html" | "html-render" | "mcp-app",
  options: { readonly encrypted?: boolean; readonly scriptsAllowed?: boolean | undefined } = {},
) {
  if (kind === "pdf") {
    return { src: `${src}${PDF_VIEWER_FRAGMENT}`, sandbox: options.encrypted ? "" : undefined };
  }
  if (kind === "html-render" || kind === "mcp-app") {
    return { src, sandbox: "allow-scripts allow-forms", name: AGENT_PAGE_FRAME_NAME };
  }
  const scripts = options.scriptsAllowed === true ? "allow-scripts " : "";
  const popups = options.encrypted ? "" : "allow-popups ";
  return { src, sandbox: `${scripts}allow-forms ${popups}allow-downloads` };
}
