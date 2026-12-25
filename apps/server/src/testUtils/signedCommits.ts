import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Stands in for gpg: signs everything and finds every signature good. */
const SIGNER = `#!/bin/sh
case "$*" in
  *--verify*)
    echo 'gpg: Good signature from "Made Up <made-up@example.com>"' >&2
    echo "[GNUPG:] GOODSIG 0123456789ABCDEF Made Up"
    ;;
  *)
    cat > /dev/null
    echo "[GNUPG:] SIG_CREATED D 1 8 00 0 0" >&2
    printf -- "-----BEGIN PGP SIGNATURE-----\\n\\nmade up\\n-----END PGP SIGNATURE-----\\n"
    ;;
esac
`;

/**
 * Sets the repository up like that of someone who signs commits and lets Git show the signatures.
 * A commit still has to ask for its signature with \`commit -S\`.
 */
export const showSignatures = Effect.fnUntraced(function* <A, E, R>(
  directory: string,
  git: (args: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const signer = (yield* Path.Path).join(directory, "made-up-gpg.sh");
  yield* fs.writeFileString(signer, SIGNER);
  yield* fs.chmod(signer, 0o755);
  yield* git(["config", "gpg.program", signer]);
  yield* git(["config", "log.showSignature", "true"]);
});
