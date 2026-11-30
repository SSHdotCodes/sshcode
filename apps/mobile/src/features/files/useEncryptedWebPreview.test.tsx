// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import { MCP_LOAD_NOTICE, useEncryptedWebPreview } from "./useEncryptedWebPreview";

const mocks = vi.hoisted(() => ({
  platform: { OS: "ios" },
  get: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
}));
vi.mock("react-native", () => ({ Platform: mocks.platform }));
vi.mock("../../lib/environmentFetch", () => ({ environmentFetch: mocks.get }));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () => ({
    _tag: "Some",
    value: { e2e: true, httpBaseUrl: "https://mac.e2e.invalid" },
  }),
}));

const id = EnvironmentId.make("mac");
const uri = "https://mac.e2e.invalid/api/assets/grant/app.html";
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
function App({ url }: { url: string }) {
  const result = useEncryptedWebPreview(url, "mcp", id);
  return (
    <span>
      {result.kind === "mcp" ? result.html : result.kind === "error" ? result.message : result.kind}
    </span>
  );
}
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  mocks.get.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it.each(["android", "ios"])(
  "on %s, keeps loading in the app until session bytes are available and cancels obsolete requests",
  async (os) => {
    mocks.platform.OS = os;
    const waiting = Promise.withResolvers<Response>();
    mocks.get.mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(html("<p>current</p>"));
    await act(async () => root.render(<App url={uri} />));
    expect(host.textContent).toBe("loading");
    await act(async () => root.render(<App url={uri + "?revision=2"} />));
    expect(mocks.get.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(host.textContent).toBe("<p>current</p>");
    await act(async () => waiting.resolve(html("<p>obsolete</p>")));
    expect(host.textContent).toBe("<p>current</p>");
  },
);

it.each(["session failure", "bodyless response", "wrong content type", "wrong origin"])(
  "reports an encrypted MCP %s without exposing a URI to the WebView",
  async (failure) => {
    if (failure === "session failure") mocks.get.mockRejectedValue(new Error("session closed"));
    else if (failure === "bodyless response")
      mocks.get.mockResolvedValue(new Response(null, { headers: { "content-type": "text/html" } }));
    else mocks.get.mockResolvedValue(new Response("wrong type"));
    await act(async () =>
      root.render(
        <App
          url={failure === "wrong origin" ? "https://other.example/api/assets/grant/app.html" : uri}
        />,
      ),
    );
    expect(host.textContent).toBe(MCP_LOAD_NOTICE);
    expect(mocks.get).toHaveBeenCalledTimes(failure === "wrong origin" ? 0 : 1);
  },
);
