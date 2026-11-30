import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-plaintext-environment-io", {
  filename: "fixture.tsx",
});
const e2eRule = createOxlintRuleHarness("t3code/no-plaintext-environment-io", {
  filename: "fixture.ts",
  ruleOptions: [{ bufferedAmount: true }],
});

describe("t3code/no-plaintext-environment-io", () => {
  rule.valid("allows environmentFetch", `await environmentFetch(url, { method: "POST" });`);
  rule.valid("allows member fetch helpers", `await client.fetch(url); await http.get(url);`);
  rule.valid("allows passing fetch as a value", `const layer = layerRemoteHttpClient(fetch);`);
  rule.valid("allows the https pseudo-origin", `const base = "https://mac.e2e.invalid";`);
  rule.valid(
    "allows a sandboxed iframe without allow-same-origin",
    `const el = <iframe src={src} sandbox="allow-scripts allow-forms" />;`,
  );
  rule.valid(
    "allows opening a real URL",
    `window.open(url, "_blank", "noopener"); const el = <a href={link} target="_blank">x</a>;`,
  );
  rule.valid("allows bufferedAmount outside E2E client code", `const n = socket.bufferedAmount;`);

  rule.invalid("reports bare fetch()", `await fetch(url);`, (output) => {
    assert.match(output, /environmentFetch/);
  });
  rule.invalid("reports globalThis.fetch()", `await globalThis.fetch(url);`);
  rule.invalid("reports window.fetch()", `await window.fetch(url);`);
  rule.invalid("reports new WebSocket()", `const ws = new WebSocket(url);`);
  rule.invalid("reports new globalThis.WebSocket()", `const ws = new globalThis.WebSocket(url);`);
  rule.invalid("reports new EventSource()", `const source = new EventSource(url);`);
  rule.invalid("reports XMLHttpRequest", `const xhr = new XMLHttpRequest();`);
  rule.invalid("reports File.downloadFileAsync", `await File.downloadFileAsync(url, dir);`);
  rule.invalid("reports FileSystem.downloadAsync", `await FileSystem.downloadAsync(url, path);`);
  rule.invalid("reports a native file upload", `await file.upload(url, { method: "POST" });`);
  rule.invalid(
    "reports an http:// pseudo-origin literal",
    `const base = "http://mac.e2e.invalid/api";`,
    (output) => {
      assert.match(output, /https only/);
    },
  );
  rule.invalid(
    "reports an http:// pseudo-origin template",
    "const base = `http://${label}.e2e.invalid/api`;",
  );
  rule.invalid("reports an iframe without sandbox", `const el = <iframe src={src} />;`);
  rule.invalid(
    "reports allow-same-origin",
    `const el = <iframe src={src} sandbox="allow-scripts allow-same-origin" />;`,
  );
  rule.invalid(
    "reports window.open of a blob URL",
    `window.open(URL.createObjectURL(blob), "_blank");`,
  );
  rule.invalid("reports window.open of a blob-named value", `window.open(blobUrl);`);
  rule.invalid(
    'reports target="_blank" on a blob link',
    `const el = <a href={objectUrl} target="_blank">Open</a>;`,
  );
  e2eRule.invalid(
    "reports bufferedAmount in E2E client code",
    `if (ws.bufferedAmount > 0) wait();`,
  );
});
