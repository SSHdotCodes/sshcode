# Mobile notifications

On a mobile build with T3 Connect, sign in and link the computer running
your chats. On that computer, turn on **Publish agent activity** in
**Settings → Connections**. For a command-line host, use `sshcode connect publish`
to enable it and `sshcode connect publish --disable` to turn it off.

On your phone, open **Settings → Notifications** and enable **Device Notifications**
for finished chats, failures, approvals and questions. Tap an alert to open
the chat.

To follow work without opening the app, enable **Live Activity Updates** on
iOS. On Android the switch is **Agent Live Updates** or **Ongoing Agent Activity**,
depending on the device. Finished results remain visible for up to 15 minutes.
Dismissing an Android card leaves future alerts on.

Ordinary alerts stay quiet while the mobile app is in the foreground. Ongoing activity continues to update. Viewing a thread on another device does not silence your phone's alerts.

Android notifications require Android 7.0 or newer and Google Play services. Android 16 and newer can promote ongoing activity to a Live Update, subject to system settings and device support. Other devices show a regular ongoing notification. Android 7's battery-saving modes can delay removal of expired cards.

Notification permission and Android notification channels are controlled in system Settings. Background delivery requires T3 Connect; a direct or Tailscale connection alone does not enable push notifications. The mobile app does not need to maintain a connection to your environment. Force-stopping the Android app in system Settings prevents push delivery until you open it again.
