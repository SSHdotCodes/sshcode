// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { playShowIfOn, ShowStage } from "../fun/shows";
import { FunSettingsPanel } from "./FunSettings";

const h = vi.hoisted(() => ({ still: false, year: null as number | null, navigate: vi.fn() }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => h.navigate,
  useLocation: () => "",
}));
vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: () => ({ casualVoice: false }),
  useUpdateScopedSettings: () => () => {},
  useScopedSettingsWriteAllowed: () => true,
}));
vi.mock("./SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./SettingsScopeContext")>()),
  useOptionalSettingsScope: () => null,
}));
vi.mock("../../state/wrapped", () => ({ useWrappedOffer: () => h.year }));
vi.mock("../HarnessMascot", () => ({
  HarnessMascot: ({ id, state, still }: { id: string; state?: string; still?: boolean }) => (
    <i data-pet={id} data-state={still ? "still" : state} />
  ),
  preloadHarnessMascot: async () => {},
}));

let root: Root;
beforeEach(() => {
  h.still = false;
  h.year = null;
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion") && h.still,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const open = () =>
  act(async () =>
    root.render(
      <>
        <FunSettingsPanel />
        <ShowStage />
      </>,
    ),
  );
const labelled = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const click = (node: Element) => act(async () => (node as HTMLElement).click());
const radio = (name: string) =>
  [...document.querySelectorAll('[role="radio"]')].find((node) => node.textContent === name)!;

it("keeps the pet you choose, and gives each chat its own again", async () => {
  await open();
  expect(radio("Each chat’s own").getAttribute("aria-checked")).toBe("true");
  await click(radio("Le Chonk"));
  expect(radio("Le Chonk").getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem("sshcode.desktop-pet")).toBe('"mistral"');
  await click(radio("Each chat’s own"));
  expect(localStorage.getItem("sshcode.desktop-pet")).toBeNull();
});

it("offers no choice of pet while there is none", async () => {
  await open();
  await click(labelled("Desktop pet"));
  expect(document.querySelectorAll('[role="radio"]')).toHaveLength(0);
});

it("throws confetti for a merge only once that is switched on", async () => {
  await open();
  const thrown = () => document.querySelector("[data-show=merge-confetti]");
  await act(async () => playShowIfOn("merge-confetti"));
  await act(async () => new Promise((done) => setTimeout(done, 50)));
  expect(thrown()).toBeNull();
  await click(labelled("Merge confetti"));
  await act(async () => playShowIfOn("merge-confetti"));
  await vi.waitFor(() => expect(thrown()).toBeTruthy());
});

it("plays a show to try it without switching it on", async () => {
  await open();
  await click(labelled("Play Merge confetti"));
  await vi.waitFor(() => expect(document.querySelector("[data-show=merge-confetti]")).toBeTruthy());
  expect(labelled("Merge confetti").getAttribute("aria-checked")).toBe("false");
});

it("plays nothing on a computer that asks for reduced motion, and says so", async () => {
  h.still = true;
  await open();
  expect(document.body.textContent).toContain("asks for reduced motion");
  expect(labelled("Play Victory dance").hasAttribute("disabled")).toBe(true);
});

it("opens your year while it is on offer", async () => {
  await open();
  expect(document.body.textContent).not.toContain("in SSHCode");
  h.year = 2026;
  await open();
  await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Open")!);
  expect(h.navigate).toHaveBeenCalledWith({ to: "/wrapped" });
});
