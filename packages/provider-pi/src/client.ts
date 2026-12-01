/**
 * Pi's client definition: settings form, label, and glyph. Browser- and
 * React Native-safe.
 *
 * @module provider-pi/client
 */
import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { PiSettings, StepCodeSettings } from "./settings.ts";

export const piClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("pi"),
  label: "Pi",
  settingsSchema: PiSettings,
  icon: {
    viewBox: "165.29 165.29 469.43 469.43",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z",
        fillRule: "evenodd",
      },
      { d: "M517.36 400H634.72V634.72H517.36Z" },
    ],
  },
});

export const stepCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("stepCode"),
  label: "Step Code",
  settingsSchema: StepCodeSettings,
  // The bird of Step Code's terminal banner, square for square, with a shorter beak so it
  // fills a small icon. Its pet (Pedal) is the same bird on its bicycle.
  icon: {
    viewBox: "0 0 13 13",
    fill: { light: "#8f74e8", dark: "#a78ff0" },
    paths: [
      {
        d: "M4 2h4v1h-4zM3 3h6v1h-6zM2 4h8v1h-8zM2 5h2v1h-2zM6 5h4v1h-4zM2 6h2v1h-2zM6 6h3v1h-3zM0 7h9v1h-9zM0 8h9v1h-9zM1 9h8v1h-8zM2 10h7v1h-7z",
      },
      {
        d: "M9 6h4v1h-4zM9 7h3v1h-3zM9 8h2v1h-2zM9 9h1v1h-1z",
        fill: { light: "#e0b93a", dark: "#f2d36b" },
      },
      { d: "M4 5h2v1h-2zM4 6h1v1h-1z", fill: { light: "#211e30", dark: "#211e30" } },
      { d: "M5 6h1v1h-1z", fill: { light: "#fff6dc", dark: "#fff6dc" } },
    ],
  },
  hasDefaultInstance: false,
});
