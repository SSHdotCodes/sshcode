/**
 * Where a program takes a secret under a name that says nothing by itself: `-p` is a password
 * for `docker login` and a port for `docker run`.
 */
interface SecretArgument {
  /**
   * A word of the command. With a second group, that group is the secret (`-pSECRET`);
   * without one, the next word is (`-p SECRET`).
   */
  readonly word: RegExp;
  /** Only after a word like this one in the same command. */
  readonly after?: RegExp;
  /** Only when a word like this one stands anywhere in the command. */
  readonly with?: RegExp;
  /** Only when `word` is the program's subcommand, not an argument to another subcommand. */
  readonly subcommand?: true;
  /**
   * The secret is a positional argument after `word` (e.g. `cargo login TOKEN`), so options
   * standing between them are skipped. Options matching `valueOptions` also skip their value word.
   */
  readonly positional?: true;
  readonly valueOptions?: RegExp;
  /** How many other words stand before the secret: 1 for `add_user NAME SECRET`. */
  readonly skip?: number;
  /** The part of the next word that is secret, as its second group: `-u NAME:SECRET`. */
  readonly value?: RegExp;
}

const option = (letter: string, more: Omit<SecretArgument, "word"> = {}): SecretArgument => ({
  word: new RegExp(`^(-${letter})(.+)?$`),
  ...more,
});
const next = (word: RegExp, more: Omit<SecretArgument, "word"> = {}): SecretArgument => ({
  word,
  ...more,
});

const registryLogin = [option("p", { after: /^login$/ })];
const mongo = [option("p")];
// A bare `-p` asks for the password, and the next word is the database.
const mysql = [next(/^(-p)(.+)$/)];
const sevenZip = [next(/^(-p)(.+)$/)];
const rar = [next(/^(-h?p)(.+)$/)];
const zip = [option("P")];
const ldap = [option("w")];
const sqlServer = [option("P")];
const mosquitto = [option("P")];
const oracle = [next(/^((?:userid=)?[^/@\s=-][^/@\s=]*\/)([^@\s]+)(?=@|$)/)];
const httpie = [next(/^(?:-a|--auth)$/, { value: /^([^\s:]+:|)(.+)$/ })];
const javaKeys = [next(/^(pass:)(.+)$/)];
const literals = [
  next(/^(--from-literal=[^=]+=)(.+)$/, { after: /^secret$/ }),
  next(/^--from-literal$/, { after: /^secret$/, value: /^([^=]+=)(.+)$/ }),
];
const assignments = /^([\w.-]+=)([^@].*)$/;
const token = [option("t")];
const hosting = [...token, next(assignments, { after: /^secrets?$/ })];
const redis = [
  option("a"),
  next(/^auth$/i),
  next(/^auth$/i, { skip: 1 }),
  next(/^(?:requirepass|masterauth)$/i),
];

const PROGRAMS: Record<string, ReadonlyArray<SecretArgument>> = {
  sshpass: [option("p")],
  "ssh-keygen": [option("N"), option("P")],

  mysql,
  mariadb: mysql,
  mysqldump: mysql,
  "mariadb-dump": mysql,
  mysqladmin: [...mysql, next(/^password$/)],
  "mariadb-admin": [...mysql, next(/^password$/)],
  mysqlimport: mysql,
  mysqlsh: mysql,
  mongosh: mongo,
  mongo,
  mongodump: mongo,
  mongorestore: mongo,
  mongoexport: mongo,
  mongoimport: mongo,
  mongostat: mongo,
  "redis-cli": redis,
  "valkey-cli": redis,
  cqlsh: [option("p")],
  sqlcmd: sqlServer,
  bcp: sqlServer,
  sqlplus: oracle,
  sqlldr: oracle,
  expdp: oracle,
  impdp: oracle,
  rabbitmqctl: [
    next(/^(?:add_user|change_password|authenticate_user)$/, {
      subcommand: true,
      skip: 1,
      valueOptions: /^(?:-n|--node|-t|--timeout|-p|--vhost|--formatter)$/,
    }),
  ],
  rabbitmqadmin: [option("p")],
  mosquitto_pub: mosquitto,
  mosquitto_sub: mosquitto,
  mosquitto_rr: mosquitto,
  ldapsearch: ldap,
  ldapadd: ldap,
  ldapmodify: ldap,
  ldapdelete: ldap,
  ldapwhoami: ldap,
  ldappasswd: [...ldap, option("s"), option("a")],

  docker: registryLogin,
  podman: registryLogin,
  nerdctl: registryLogin,
  buildah: registryLogin,
  skopeo: registryLogin,
  helm: registryLogin,
  oras: registryLogin,
  crane: registryLogin,
  az: registryLogin,
  oc: [...registryLogin, ...literals],
  kubectl: literals,
  aws: [
    next(/^(?:(--secret-string=)(.+)|--secret-string)$/),
    next(/^(?:(--value=)(.+)|--value)$/, { with: /^(?:--type=)?SecureString\b/ }),
  ],
  fly: hosting,
  flyctl: hosting,
  supabase: hosting,
  doctl: token,
  vercel: token,
  doppler: [
    next(assignments, { after: /^secrets$/ }),
    next(/^set$/, { after: /^secrets$/, skip: 1 }),
  ],
  gh: [next(/^(?:(--body=)(.+)|--body|-b)$/, { after: /^secret$/ })],
  pulumi: [next(/^--secret$/, { after: /^set$/, skip: 1 })],
  vault: [
    next(/^login$/, {
      subcommand: true,
      positional: true,
      value: /^()([^=]+={0,2})$/,
      valueOptions:
        /^--?(?:address|namespace|ns|method|path|format|field|ca-cert|ca-path|client-cert|client-key|tls-server-name|header|mfa)$/,
    }),
    next(assignments, { after: /^(?:put|patch|write)$/ }),
  ],
  mc: [next(/^set$/, { after: /^alias$/, skip: 3 }), next(/^add$/, { after: /^host$/, skip: 3 })],
  ngrok: [
    next(/^(?:add-)?authtoken$/, {
      positional: true,
      valueOptions: /^(?:-c|--config|--log|--log-format|--log-level)$/,
    }),
  ],
  bw: [
    next(/^login$/, {
      subcommand: true,
      positional: true,
      skip: 1,
      valueOptions: /^--?(?:method|code|session|response)$/,
    }),
    next(/^unlock$/, {
      subcommand: true,
      positional: true,
      valueOptions: /^--?(?:session|passwordfile|passwordenv)$/,
    }),
  ],

  twine: [option("p")],
  poetry: [option("p", { after: /^publish$/ }), next(/^pypi-token\./)],
  cargo: [
    next(/^login$/, {
      subcommand: true,
      positional: true,
      valueOptions: /^--?(?:registry|color|config|manifest-path|target-dir|C|Z)$/,
    }),
  ],
  wandb: [
    next(/^login$/, {
      subcommand: true,
      positional: true,
      valueOptions: /^--?host$/,
    }),
  ],

  zip,
  zipcloak: zip,
  unzip: zip,
  "7z": sevenZip,
  "7za": sevenZip,
  "7zr": sevenZip,
  "7zz": sevenZip,
  rar,
  unrar: rar,
  openssl: [
    next(/^-(?:1|5|6|apr1)$/, { after: /^passwd$/ }),
    next(/^(pass:)(.+)$/),
    next(/^((?:hex)?key:)(.+)$/),
    next(/^-(?:k|K|hmac)$/),
  ],
  keytool: javaKeys,
  jarsigner: javaKeys,
  apksigner: javaKeys,
  veracrypt: [option("p")],
  htpasswd: [
    next(/^-(?=[a-zA-Z]*n)[a-zA-Z]*b[a-zA-Z]*$/, { skip: 1 }),
    next(/^-(?![a-zA-Z]*n)[a-zA-Z]*b[a-zA-Z]*$/, { skip: 2 }),
  ],
  security: [
    option("w", { after: /^(?:add|set)-/ }),
    option("p", { after: /^(?:unlock-keychain|create-keychain|set-keychain-password)$/ }),
    option("k", { after: /^set-(?:key|internet-password|generic-password)-partition-list$/ }),
    option("P", { after: /^import$/ }),
  ],
  // `@keychain:NAME` and `@env:NAME` say where the password is.
  altool: [next(/^-p$/, { value: /^()([^@].*)$/ })],

  // Curl's flags without a value may stand before the `u` in the same word.
  curl: [
    next(/^(-[#0-46afgGiIjJkKlLnNOpqRsSvZ]*u[^\s:]*:)(.+)$/),
    next(/^(?:-[#0-46afgGiIjJkKlLnNOpqRsSvZ]*[uU]|--user|--proxy-user)$/, {
      value: /^([^\s:/]*:)(?!\/\/)(.+)$/,
    }),
    next(/^(?:-x|--proxy|--preproxy)$/, {
      value: /^((?:[a-z0-9]+:\/\/)?[^\s:/@]+:)([^\s/]+)(?=@)/i,
    }),
    next(/^(?:-E|--cert|--proxy-cert)$/, { value: /^(.*[^:\\]:)([^:/\\]+)$/ }),
    next(/^(?:-b|--cookie)$/),
  ],
  http: httpie,
  https: httpie,
  xh: httpie,
  lftp: [next(/^-u$/, { value: /^([^,]+,)(.+)$/ })],
  smbclient: [next(/^(?:-U|--user)$/, { value: /^([^%]+%)(.+)$/ })],
  nmcli: [next(/^password$/)],
  networksetup: [next(/^-setairportnetwork$/, { skip: 2 })],
  wpa_passphrase: [next(/^wpa_passphrase$/, { skip: 1 })],
  xfreerdp: [next(/^(\/p:)(.+)$/)],
};

export const SECRET_ARGUMENTS: ReadonlyMap<string, ReadonlyArray<SecretArgument>> = new Map(
  Object.entries(PROGRAMS),
);

/** Programs that take a setting as two words: `aws configure set NAME VALUE`. */
export const SETTING_PROGRAMS: ReadonlySet<string> = new Set([
  "aws",
  "bundle",
  "composer",
  "doppler",
  "gcloud",
  "git",
  "launchctl",
  "npm",
  "pnpm",
  "poetry",
  "pulumi",
  "rclone",
  "setenv",
  "setx",
  "yarn",
]);

/** Programs whose `-p` maps a port, so a number after it is no password. */
export const CONTAINER_PROGRAMS: ReadonlySet<string> = new Set([
  "container",
  "docker",
  "kubectl",
  "nerdctl",
  "podman",
]);

/** A command that reads a secret from its input, as in `echo SECRET | docker login --password-stdin`. */
export const READS_SECRET_FROM_INPUT =
  /--password-stdin|--with-token|--passphrase-fd[ =]0|\bsudo\b[^|;&]*\s-[a-zA-Z]*S\b|\b(?:chpasswd|kinit|cryptsetup)\b|\bpasswd\b[^|;&]*--stdin|\bsecret\s+(?:put|set)\b|\bsecrets\s+(?:create|versions\s+add)\b/;
