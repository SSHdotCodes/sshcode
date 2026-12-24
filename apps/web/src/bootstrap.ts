import { isChatWindow } from "./chatWindow/chatWindowRole";
import { showBootError } from "./lib/bootError";
import { showServerTroubleOnSplash } from "./lib/serverTrouble";

if (!isChatWindow()) showServerTroubleOnSplash();

// Bundled dev can move UI code into shared chunks. Load it only after this
// entry runs the React refresh preamble, and catch failures before React mounts.
// A chat in a window of its own has its own entry, without the rest of the app.
void (isChatWindow() ? import("./chatWindow/main") : import("./main"))
  .then(({ startup }) => startup)
  .catch(showBootError);
