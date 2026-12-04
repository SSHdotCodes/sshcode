// scratch root and delete them (2026-12-03). Tests that need one of these set it themselves.
const LIVE_SERVER_VARIABLES = [
  "T3CODE_ENVIRONMENT_LABEL",
  "T3CODE_CHAT_TEMP_ROOT",
  "T3CODE_RELAY_CONNECTOR_UNIT",
  "T3CODE_RELAY_CONNECTOR_ENV_FILE",
  "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  "T3CODE_THREAD_ID",
  "T3CODE_CLI_PATH",
  "T3CODE_HOME",
  "T3CODE_PORT",
];

for (const name of LIVE_SERVER_VARIABLES) delete process.env[name];
