import type { SecretStore, SecretStoreRecord } from "../../../services/settings/secretStore/SecretStore";
import type { ResolvedModel } from "../../../llm/modelRouter";

export const workspaceMode = process.env.AI_NOVEL_DEPLOYMENT === "workspace";
const gateway = process.env.AI_NOVEL_PLATFORM_GATEWAY_URL;
const token = process.env.AI_NOVEL_PLATFORM_INTERNAL_TOKEN;
if (
  workspaceMode &&
  (!gateway ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(gateway) ||
    !token ||
    !process.env.AI_NOVEL_ACCESS_TOKEN ||
    !process.env.AI_NOVEL_WORKSPACE_DIR ||
    !process.env.DATABASE_URL?.startsWith("file:"))
) {
  throw Error("工作区必须由平台启动");
}
interface Provider {
  provider: string;
  displayName: string;
  defaultModel: string;
  models: string[];
  capabilityProvider: string;
  protocol: "openai_compatible" | "anthropic";
  reasoningEnabled: boolean;
  reasoningEffort: string | null;
  concurrencyLimit: number;
  requestIntervalMs: number;
  createdAt: number;
  updatedAt: number;
}
interface Catalog {
  providers: Provider[];
  modelRoutes: (Omit<ResolvedModel, "routeKey" | "routeDegraded"> & { taskType: string })[];
}
let cached: Promise<Catalog> | undefined;
let expires = 0;
export function invalidateCatalog() {
  cached = undefined;
}
export function catalog(): Promise<Catalog> {
  if (!workspaceMode) throw Error("Not a platform workspace");
  if (!cached || Date.now() >= expires) {
    expires = Date.now() + 30000;
    cached = fetch(`${gateway}/internal/platform/catalog`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
      .then(async (response) => {
        if (!response.ok) throw Error("无法读取平台模型");
        return (await response.json()) as Catalog;
      })
      .catch((error) => {
        invalidateCatalog();
        throw error;
      });
  }
  return cached;
}
export function connection(provider: string) {
  if (!workspaceMode || !/^[a-z][\w-]*$/.test(provider)) throw Error("平台厂商无效");
  return {
    baseURL: `${gateway}/internal/platform/proxy/${provider}`,
    apiKey: token!,
    authMode: "bearer" as const,
  };
}
export async function platformProvider(provider: string, model?: string) {
  const selected = (await catalog()).providers.find((p) => p.provider === provider);
  if (!selected || (model && !selected.models.includes(model))) throw Error("所选模型未开放，请联系管理员");
  return selected;
}
function record(p: Provider): SecretStoreRecord {
  const { baseURL, apiKey, authMode } = connection(p.provider);
  return {
    ...p,
    baseURL,
    key: apiKey,
    authMode,
    model: p.defaultModel,
    isActive: true,
    hiddenModels: "[]",
    availableModels: JSON.stringify(p.models),
    createdAt: new Date(p.createdAt),
    updatedAt: new Date(p.updatedAt),
  };
}
async function denied(): Promise<never> {
  throw Error("模型设置由平台管理");
}
export const platformStore: SecretStore = {
  async listProviders(options) {
    return (await catalog()).providers
      .filter((p) => !options?.providers || options.providers.includes(p.provider))
      .map(record);
  },
  async getProvider(provider) {
    const item = (await catalog()).providers.find((p) => p.provider === provider);
    return item ? record(item) : null;
  },
  async hasProvider(provider) {
    return !!(await this.getProvider(provider));
  },
  createProvider: denied,
  updateProvider: denied,
  upsertProvider: denied,
  deleteProvider: denied,
};
