# Use SSHCode as your default browser

On macOS, the desktop app can be your default web browser. Links you open from other apps then
open in SSHCode. When the thread on screen shows its browser panel, the link opens there as a new
tab. Otherwise it starts a new thread without a project, with the browser panel maximized on the
page, so you can ask an agent about it right away.

Choose **SSHCode** under **System Settings → Desktop & Dock → Default web browser**. To go back,
choose another browser there.

HTML files you open from Finder open the same way. [Prompt links](prompt-links.md) to
app.t3.codes open in the app as a draft.

A link that launches SSHCode waits until the app has connected to its environment, then opens.

## Browse with an agent

Ask an agent to open a website or test your app. Its browser tabs appear in the chat's Browser
panel, where you can watch, switch tabs, and take control. An agent can read a tab you control,
but needs its own tab or your released control before interacting with it. Browser profiles let
you choose which saved logins a new tab uses.

Agents inspect pages as compact text by default and request images when they need visual detail.
Ask for a screenshot to keep a copy. Under **Settings → Browser & devices**,
**Agent browser access** controls access to the browser and can be set per project.
Use **Settings → Skills & tools** to change individual browser tools for all
providers or just one.

## Open a link outside SSHCode

On web or desktop, hold Command on Mac or Ctrl on Windows and Linux while
clicking a chat or terminal link to use your system browser. Under **Settings →
Browser & devices**, use **Open links in** to choose the usual destination.
**Open pull requests in SSHCode** controls pull request links separately.
