/**
 * Constants for the built-in `Qwen Code · ModelScope` ACP Registry instance
 * backed by ModelScope's international API-Inference endpoint (`modelscope.ai`).
 *
 * Kept free of runtime imports so settings, hydration, drivers, and clients
 * can share the exact identifiers.
 */
export const MODELSCOPE_QWEN_INSTANCE_ID = "qwen_modelscope";
export const MODELSCOPE_QWEN_DISPLAY_NAME = "Qwen Code · ModelScope";
export const MODELSCOPE_SHARED_KEY_ID = "modelscope";
export const MODELSCOPE_API_KEY_ENV = "MODELSCOPE_API_KEY";
export const MODELSCOPE_INFERENCE_BASE_URL = "https://api-inference.modelscope.ai/v1";
export const MODELSCOPE_BALANCE_URL = "https://modelscope.ai/openapi/v1/magicubes/balance";
export const MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID = "Qwen-Ambassador/Qwen4-Max";
export const MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME = "Qwen4 Max";
export const MODELSCOPE_QWEN_HOME_DIR_NAME = "qwen-modelscope";

export function isModelScopeQwenInstanceId(instanceId: string): boolean {
  return instanceId === MODELSCOPE_QWEN_INSTANCE_ID;
}
