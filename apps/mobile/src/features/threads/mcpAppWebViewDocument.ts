// A srcdoc frame has an opaque origin. Resource errors, CSP refusals and uncaught
// storage/fetch errors are reported through the same source-checked bridge, once per view.
function observeInlineApp(html: string) {
  const observer = `<script>(function(){
    var reported=false;
    function report(){if(!reported){reported=true;parent.postMessage({t3:"load-failed"},"*");}}
    var originalFetch=window.fetch;
    if(originalFetch) window.fetch=function(){
      var pending=originalFetch.apply(this,arguments);
      pending.then(function(r){if(!r.ok && r.type!=="opaque")report();},report);
      return pending;
    };
    window.addEventListener("error",report,true);
    window.addEventListener("unhandledrejection",report);
    document.addEventListener("securitypolicyviolation",report);
  })();</script>`;
  // The server's stored CSP precedes even our listener. Leave it and the captured bytes intact.
  const prefix =
    /^(?:\uFEFF?\s*<!doctype[^>]*>\s*)?(?:<meta http-equiv="Content-Security-Policy" content="[^"]*">)?/i.exec(
      html,
    )![0];
  return prefix + observer + html.slice(prefix.length);
}

// The WebView loads a tiny outer page that hosts the app in a real
// opaque-origin iframe, as web does, so the app's `window.parent` and the
// `event.source` of host replies are a real window, which the MCP Apps SDK
// requires. The outer page only relays: app → React Native, and host
// replies (injected as `__t3McpAppReceive(...)`) → app.
//
// Android exposes `ReactNativeWebView` to every frame, so a frame nested in
// the app could post to React Native directly. The outer page therefore wraps
// what it relays with a secret only it holds, and React Native drops anything
// else. The bridge belongs to the captured document: once the app frame loads
// a second time (it navigated itself), the outer page stops relaying and says
// so, rather than letting a page T3 never served pose as the app. This is not
// a confidentiality boundary: a frame can always navigate itself, so the app
// could carry anything it read out in a URL either way.
export function mcpAppWebViewDocument(
  source: { uri: string } | { html: string },
  allow: string,
  secret: string,
  frameDomains: ReadonlyArray<string> = [],
) {
  const inline = "html" in source;
  const content = inline ? observeInlineApp(source.html) : source.uri;
  const attribute = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  // The parent constrains frame navigation. Its srcdoc inherits this policy, so retain
  // the validated frame domains the captured app already declared for nested frames.
  const framePolicy = inline
    ? `<meta http-equiv="Content-Security-Policy" content="frame-src about: ${attribute(frameDomains.join(" "))}">`
    : "";
  return `<!doctype html><html><head>${framePolicy}<meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><iframe id="app" sandbox="allow-scripts allow-forms" allow="${attribute(allow)}"></iframe>
<script>(function(){var frame=document.getElementById("app"),secret=${JSON.stringify(secret)},loads=0,live=true;
var send=function(m){window.ReactNativeWebView.postMessage(JSON.stringify({secret:secret,message:m}));};
frame.addEventListener("load",function(){loads+=1;if(loads>1&&live){live=false;send({t3:"navigated"});}});
window.addEventListener("message",function(e){if(live&&e.source===frame.contentWindow)send(e.data);});
window.__t3McpAppReceive=function(m){live&&frame.contentWindow&&frame.contentWindow.postMessage(m,"*");};
frame.${inline ? "srcdoc" : "src"}=${JSON.stringify(content).replace(/</g, "\\u003c")};})();</script></body></html>`;
}
