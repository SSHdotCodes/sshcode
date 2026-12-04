/**
 * Static `/link` invite page and self-hosted `/link.js` script served by the T3 Connect link host.
 *
 * Security invariants:
 * - No inline scripts (safe under strict `script-src 'self'` CSP) and `referrer=no-referrer`.
 * - Reads the invite secret strictly from `window.location.hash`, never from query params, and
 *   makes zero network requests.
 * - Immediately strips the `#fragment` from browser history via `history.replaceState` after
 *   reading it so the one-time secret does not linger in the address bar or session history.
 * - Builds a `sshcode://link/<host>#v=1&s=<secret>` deep link that only pre-fills SSHCode (never
 *   auto-accepts).
 */
export const LINK_INVITE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>SSHCode Link Invite</title>
</head>
<body>
<main>
<h1>SSHCode link invite</h1>
<p id="status">This is an SSHCode link invite. In SSHCode, choose Link to another chat… → On another computer → Paste an invite.</p>
<p><a id="open-app" hidden rel="noreferrer">Open in SSHCode</a></p>
<p><button id="copy-link" type="button" hidden>Copy invite link</button></p>
</main>
<script src="/link.js" defer></script>
</body>
</html>`;

export const LINK_INVITE_SCRIPT = `(() => {
  const loc = window.location;
  const openLink = document.getElementById("open-app");
  const copyBtn = document.getElementById("copy-link");
  const status = document.getElementById("status");
  if (!openLink || !copyBtn || !status) return;
  const isHttps = loc.protocol === "https:";
  const portOk = loc.port === "" || loc.port === "443";
  const pathOk = loc.pathname === "/link" && loc.search === "";
  const rawHash = typeof loc.hash === "string" && loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  if (!isHttps || !portOk || !pathOk || !loc.hostname || !rawHash) return;
  let version = null;
  let secret = null;
  for (const part of rawHash.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return;
    const key = part.slice(0, eq);
    let value;
    try {
      value = decodeURIComponent(part.slice(eq + 1));
    } catch {
      return;
    }
    if (key === "v") {
      if (version !== null) return;
      version = value;
    } else if (key === "s") {
      if (secret !== null) return;
      secret = value;
    } else {
      return;
    }
  }
  if (version !== "1" || !secret || secret.length > 512 || /[\\s\\x00-\\x1f\\x7f]/.test(secret)) return;
  const host = loc.hostname.toLowerCase();
  const encodedSecret = encodeURIComponent(secret);
  const canonicalInvite = "https://" + host + "/link#v=1&s=" + encodedSecret;
  // Strip the secret fragment from browser history immediately after reading it.
  try {
    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(null, "", loc.pathname);
    }
  } catch {}
  openLink.setAttribute("href", "sshcode://link/" + host + "#v=1&s=" + encodedSecret);
  openLink.hidden = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    copyBtn.hidden = false;
    copyBtn.addEventListener("click", () => {
      navigator.clipboard.writeText(canonicalInvite).then(
        () => { copyBtn.textContent = "Copied"; },
        () => {},
      );
    });
  }
})();\n`;
