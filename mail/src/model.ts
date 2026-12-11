import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";

/**
 * 模型客户端工厂（实现细则：模型客户端可注入）。
 * 生产 = AI SDK openai-compatible（DeepSeek/Kimi/GLM 同端点形态）；
 * 测试注入 MockLanguageModel，不经过本模块。worker/judge 只认 LanguageModel 实例。
 */
export interface ModelSettings {
  baseURL: string;
  model: string;
  apiKey: string;
}

/**
 * 传给 generateText / generateObject 的 providerOptions（与 ai 的 ProviderOptions 结构等价：
 * Record<provider 名, Record<参数名, JSON 值>>）。本地声明，免得为一个类型引入 @ai-sdk/provider-utils。
 */
export type ModelProviderOptions = Record<string, Record<string, string>>;

/** createOpenAICompatible 的 name */
export const MODEL_PROVIDER_NAME = "mail-agent";

/**
 * providerOptions 的键：openai-compatible 按 name 的 camelCase 形式取（用原始名会触发弃用警告）。
 */
export const MODEL_PROVIDER_OPTIONS_KEY = "mailAgent";

export function createModel(settings: ModelSettings): LanguageModel {
  const provider = createOpenAICompatible({
    name: MODEL_PROVIDER_NAME,
    baseURL: settings.baseURL,
    apiKey: settings.apiKey,
  });
  return provider.chatModel(settings.model);
}

/**
 * 思考强度 → providerOptions（openai-compatible 把它落成请求体的 `reasoning_effort`）。
 * 不配则返回 undefined：请求里不带该参数，由服务端默认决定。
 */
export function modelProviderOptions(
  reasoningEffort: "low" | "high" | "max" | undefined
): ModelProviderOptions | undefined {
  return reasoningEffort ? { [MODEL_PROVIDER_OPTIONS_KEY]: { reasoningEffort } } : undefined;
}
