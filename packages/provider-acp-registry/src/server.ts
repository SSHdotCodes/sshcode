/**
 * ACP Registry's server entry: the driver and adapter driver the server
 * registers, the catalog layer it provides once, and the managed-binary
 * directories the terminal manager keeps off agent PATHs.
 *
 * The catalog and runtime coordinator are services; import them from
 * `./server/AcpRegistrySupport` and `./server/AcpRegistryRuntimeCoordinator`.
 *
 * @module provider-acp-registry/server
 */
export { AcpRegistryDriver, type AcpRegistryDriverEnv } from "./server/driver.ts";
export {
  AcpRegistryAdapterV2Driver,
  type AcpRegistryAdapterV2DriverEnv,
} from "./server/adapter.ts";
export { acpRegistryManagedBinaryDirectories } from "./server/AcpRegistrySupport.ts";
export { kimiMcpDiscoveryInstructions } from "./server/kimiMcpDiscovery.ts";
export { MINIMAX_API_KEY_ENV } from "./server/minimaxAcp.ts";
export {
  buildModelScopeQwenHomeSettings,
  discoverModelScopeModels,
  isCurrentModelScopeQwenChatModel,
  MODELSCOPE_FIXED_QWEN4_MAX,
  MODELSCOPE_GENERIC_USER_AGENT,
  MODELSCOPE_NOT_SET_UP_MESSAGE,
  ModelScopeEndpoints,
  readModelScopeUsageLimits,
  syncModelScopeQwenHomeSettings,
} from "./server/modelscope.ts";
export { VIBE_SESSION_MAIN, VIBE_STEERING } from "./server/vibeSession.ts";
