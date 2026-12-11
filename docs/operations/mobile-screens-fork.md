# Building the mobile Screens dependency

The mobile v5 stack uses a committed tarball from the
[T3 Screens fork](https://github.com/pingdotgg/react-native-screens/tree/t3-v5.0.0-t3.27),
plus the local patch described in [apps/mobile/deps/README.md](../../apps/mobile/deps/README.md).
The fork owns the integration changes; the app does not patch this package.
Each archive includes compiled JavaScript, declarations, native source and
`t3-fork.json` recording its version, source commit and upstream base.

To reproduce an archive, use Node 24 and the repository's pinned Yarn from a
clean fork checkout at the source commit recorded in its `t3-fork.json`:

```sh
yarn --cwd /tmp/t3-screens-fork pack:t3 /absolute/path/to/t3code/apps/mobile/deps
```

For an update, sync the fork's `main` with upstream, merge it and the required
proposal branches into `t3/main`, increment the `5.0.0-t3.N` version, pin `t3Fork.upstreamCommit` to the
integrated upstream SHA and commit.
Run `pack:t3` from that clean checkout and tag the source as `t3-v<version>`.
Publish the source commit and tag to the fork before submitting the app change.
Replace the old archive, update `apps/mobile/package.json` and run `vp i` to
regenerate the lockfile. Verify mobile types and affected navigation tests.
Changes to native source also require rebuilding and testing the native client.

The same iOS binary supports iPhone, iPad, and Duo. Only iPad uses the Split
host's workspace columns. iPhones, the Duo included, keep the phone navigator and
show the chat list beside it when the window is regular-width and wide enough, so
a fold resizes one tree instead of swapping hosts and remounting open screens.
UIKit hinge updates only widen the Duo's rotation; regular phones stay portrait.
Use the normal EAS build profiles and update channels. The Duo's fold and side
bar data needs a binary built with the iOS 27.1 SDK; an OTA cannot add the
native APIs.
