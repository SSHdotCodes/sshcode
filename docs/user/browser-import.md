# Import browser sessions

The desktop app can import cookies from another browser so you can reuse its signed-in sessions
in the preview browser.

Open **Settings → Browser & devices → Browser profiles → Add profile**, then choose a browser under
**Import from**. Close the source browser before importing, and allow an operating-system keyring
unlock prompt if one appears.

This is a one-time copy. Later login changes stay separate between the two browsers, and some
sites may still require you to sign in again.

SSHCode skips Google sign-ins when importing. It keeps Google cookies local to each browser
and profile. Sign in to Google in the profile you're using. Choose **Add another account** for each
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

## Choose a profile

You can add up to 24 profiles alongside **Default**. In **Browser profiles**, open a profile's
menu and choose **Set as default** for future tabs. Existing tabs
keep the profile they opened with. Reload an open page after importing.

An agent using a profile can act on sites where that profile is signed in.
Choose a separate profile for work that shouldn't use those logins. **Incognito**
clears its data when the app closes.
