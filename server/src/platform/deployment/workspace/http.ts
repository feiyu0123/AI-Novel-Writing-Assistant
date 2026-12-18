import type { RequestHandler } from "express";
import { catalog } from "./index";
import { MODEL_ROUTE_TASK_TYPES } from "../../../llm/modelRouter";

export const workspaceRequestPolicy: RequestHandler = async (req, res, next) => {
  const path = req.path.toLowerCase().replace(/\/+$/, "");
  const read = req.method === "GET";
  const deny = () => {
    res.status(403).json({ success: false, code: "WORKSPACE_SETTING_MANAGED", error: "该设置由平台管理员维护" });
  };
  const send = (data: unknown) => {
    res.json({ success: true, data });
  };
  if (/^\/(auto-director\/channel-callbacks|access|rag\/connection-tests)(\/|$)/.test(path)) return deny();
  if (path === "/rag/reindex" && req.body) req.body.tenantId = process.env.RAG_DEFAULT_TENANT;
  if (path === "/runtime/capabilities")
    return send({
      demo: false,
      platform: true,
      features: {
        rag: process.env.RAG_ENABLED === "true",
        images: true,
        externalChannels: false,
        providerSettings: false,
        marketRadar: true,
        manuscript: true,
        drama: true,
        comic: true,
      },
    });
  if (!/^\/(settings|llm)(\/|$)/.test(path)) return next();
  if (
    /^\/settings\/(style-engine-runtime|world-generation-timeout|llm-history|auto-director\/(chapter-budget|issue-policy|approval-preferences|pending-review-auto-promotion))$/.test(
      path,
    )
  )
    return next();
  if (path === "/settings/llm-selection" && read) return next();
  if (read && path === "/settings/quick-setup/status") return next();
  if (read && /^\/settings\/model-compat\/[^/]+$/.test(path)) return next();
  if (read && path === "/settings/api-keys/balances") return send([]);
  if (read && path === "/settings/model-proxy") return send({ proxyUrl: "" });
  try {
    const { providers, modelRoutes } = await catalog();
    if (
      path === "/settings/llm-selection" &&
      req.method === "PUT" &&
      providers.some((p) => p.provider === req.body?.provider && p.models.includes(req.body.model))
    )
      return next();
    if (!read) return deny();
    if (path === "/llm/model-routes")
      return send({
        routes: modelRoutes,
        taskTypes: MODEL_ROUTE_TASK_TYPES,
        useProviderDefaultOutputLimit: false,
      });
    if (path === "/llm/providers")
      return send(
        Object.fromEntries(
          providers.map((p) => [
            p.provider,
            { name: p.displayName, models: p.models, defaultModel: p.defaultModel },
          ]),
        ),
      );
    if (path === "/settings/api-keys")
      return send(
        providers.map((p) => ({
          ...p,
          kind: p.provider.startsWith("custom") ? "custom" : "builtin",
          name: p.displayName,
          currentModel: p.defaultModel,
          currentBaseURL: "",
          defaultBaseURL: "",
          currentAuthMode: "bearer",
          isConfigured: true,
          isActive: true,
          requiresApiKey: false,
          hiddenModels: [],
          imageModels: p.models,
          supportsImageGeneration: true,
          supportsReasoningEffort: false,
        })),
      );
    deny();
  } catch (error) {
    next(error);
  }
};
