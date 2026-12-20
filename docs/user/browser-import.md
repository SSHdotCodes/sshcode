# Import browser sessions

The desktop app can import cookies from another browser so you can reuse its signed-in sessions
in the preview browser.

Open **Settings → Browser & devices → Browser profiles → Add profile**, then choose a browser under
**Import from**. Close the source browser before importing, and allow an operating-system keyring
unlock prompt if one appears.

This is a one-time copy. Later login changes stay separate between the two browsers, and some
sites may still require you to sign in again.

SSHCode skips Google sign-ins when importing. It keeps Google cookies local to each browser
and profile. Sign in directly in each browser, then use **Add another account** for each
additional Google account.

On Mac, Aside, Comet and Arc appear under **Import from** once a browser profile has a cookie
database. An empty profile folder stays hidden.

On macOS, Safari imports need Full Disk Access. Choose **Allow**, drag SSHCode into the
System Settings permission list, and turn access on. **Continue** becomes available when access
is detected. macOS may require you to quit and reopen SSHCode before the grant applies; reopen
the import wizard afterward. You can revoke Full Disk Access once the import is done.

On Windows, import supports Firefox and Helium profiles that use standard profile encryption.
Other Chromium-based browsers use app-bound encryption and cannot be imported. Partitioned cookies
are skipped on all platforms.

## Using SSHCode on paired computers

The Default profile and matching saved profiles in SSHCode share supported website sign-ins in
both directions. Use **Incognito** to keep a session on this device. A private agent working
in a paired profile can act as its signed-in user. The browser tool in guest and linked chats uses
isolated sessions. This tool check does not sandbox a shell running as the device owner.

An import into Default or a saved profile also reaches private agent tabs using that profile.
The Mac agent browser picks up existing imports when the profile opens. A paired remote host applies the
encrypted update when its matching profile opens or receives the change. Reload an already
open page to see the new session. A tab keeps the profile it opened with.

SSHCode sends encrypted changes over the existing SSH connection. It includes persistent,
secure cookies for public sites that are marked HttpOnly or have a sign-in-related name.
It skips local apps, SSHCode session cookies, temporary cookies and partitioned cookies.
Sites that also require device credentials or local storage may ask you to sign in again.

When a machine is offline, it keeps its current sessions until it reconnects. Clearing a
profile sends sign-outs. A sign-out wins over a concurrent cookie refresh. For immediate
revocation on an offline device, end the session with the website as well.

The Mac preview uses its normal browser keychain. SSHCode encrypts saved agent browser
state and cookie changes on both computers. Temporary session cookies stay in memory.
When upgrading the Mac agent browser, SSHCode keeps the previous profile in an owner-only
recovery folder. A remote host does the same if it cannot safely convert every site. The original can
still contain sign-ins until you clear the profile.

Keep `server-browser/profiles`, including its quarantine folder, out of backups.
Protect the operating system account on each computer. An owner-approved program
running in that account may have access to the same sessions.
