const crypto = require("node:crypto");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { fail, ok, json, body, bytes } = require("./http.cjs");
const tasks = [
  "planner",
  "writer",
  "review",
  "light_review",
  "critical_review",
  "repair",
  "replan",
  "state_resolution",
  "summary",
  "fact_extraction",
  "chat",
];
const invalid = () => fail(400, "请检查厂商、地址和开放模型");
function secret(ctx, provider, value, encrypt = false) {
  if (!value) return null;
  const key = crypto.createHash("sha256").update(ctx.env.PLATFORM_MASTER_KEY).digest();
  if (encrypt) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(provider));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(
      ":",
    );
  }
  const [iv, tag, data] = value
    .split(":")
    .slice(1)
    .map((v) => Buffer.from(v, "base64"));
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(provider));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString();
}
function providers(db, admin = false) {
  return db
    .prepare("SELECT * FROM providers ORDER BY sortOrder,createdAt")
    .all()
    .filter((p) => admin || p.isActive)
    .map((row) => {
      const { encryptedApiKey, modelsJson, hiddenModelsJson, baseURL, authMode, ...config } = row;
      const hiddenModels = JSON.parse(hiddenModelsJson);
      const models = JSON.parse(modelsJson).filter((m) => admin || !hiddenModels.includes(m));
      return {
        ...config,
        models,
        isActive: !!row.isActive,
        reasoningEnabled: !!row.reasoningEnabled,
        ...(admin ? { hasApiKey: !!encryptedApiKey, baseURL, authMode, hiddenModels } : {}),
      };
    });
}
function catalog(db) {
  const list = providers(db);
  return {
    providers: list,
    modelRoutes: db
      .prepare("SELECT * FROM model_routes")
      .all()
      .filter((r) => list.some((p) => p.provider === r.provider && p.models.includes(r.model))),
  };
}
const { responseGuard } = require("../../demo/src/models/responseGuard.cjs");
const { resolveEndpoint } = require("../../demo/src/models/endpoint.cjs");
const { Agent } = require(
  require.resolve("undici", { paths: [require("node:path").resolve(__dirname, "../../server")] }),
);
// Pin public DNS results at connection time. Literal IPs bypass lookup and are checked separately.
const publicDispatcher = new Agent({
  connect: {
    lookup(host, options, done) {
      resolveEndpoint(`https://${host}`).then(
        (rows) => (options.all ? done(null, rows) : done(null, rows[0].address, rows[0].family)),
        done,
      );
    },
  },
});
async function upstream(ctx, p, endpoint, payload, signal, incoming = {}) {
  const key = secret(ctx, p.provider, p.encryptedApiKey);
  const headers = {};
  if (!(payload instanceof FormData)) headers["content-type"] = "application/json";
  if (p.authMode === "bearer") headers.authorization = `Bearer ${key}`;
  if (p.authMode === "x-api-key") headers["x-api-key"] = key;
  if (p.protocol === "anthropic") {
    headers["anthropic-version"] = incoming["anthropic-version"] || "2023-06-01";
    if (incoming["anthropic-beta"]) headers["anthropic-beta"] = incoming["anthropic-beta"];
  }
  const target = new URL(p.baseURL);
  const restricted = ctx.env.PLATFORM_ALLOW_PRIVATE_UPSTREAM === "false";
  if (restricted && require("node:net").isIP(target.hostname.replace(/[\[\]]/g, "")))
    await resolveEndpoint(target.href, undefined, signal);
  return fetch(p.baseURL + endpoint, {
    signal,
    redirect: "error",
    method: payload ? "POST" : "GET",
    headers,
    ...(restricted ? { dispatcher: publicDispatcher } : {}),
    body: payload instanceof FormData ? payload : payload ? JSON.stringify(payload) : undefined,
  });
}
async function* guarded(stream, patterns) {
  const guards = patterns.filter(Boolean).map(responseGuard);
  try {
    for await (const chunk of stream) yield guards.reduce((buf, g) => g.push(buf), Buffer.from(chunk));
    for (const [i, g] of guards.entries())
      yield Buffer.from(guards.slice(i + 1).reduce((buf, next) => next.push(buf), g.tail()));
  } finally {
    for (const g of guards) g.dispose();
  }
}
function save(ctx, provider, input, previous) {
  const { db } = ctx;
  const { models, hiddenModels = [], defaultModel, authMode = "bearer", protocol = "openai_compatible" } = input;
  if (
    !/^[a-z][\w-]{0,63}$/.test(provider) ||
    !Array.isArray(models) ||
    !Array.isArray(hiddenModels) ||
    !models.includes(defaultModel) ||
    hiddenModels.includes(defaultModel) ||
    [...models, ...hiddenModels].some((m) => typeof m !== "string" || !m.trim() || m.length > 256) ||
    !["bearer", "x-api-key", "none"].includes(authMode) ||
    !["openai_compatible", "anthropic"].includes(protocol)
  )
    throw invalid();
  const url = URL.parse(input.baseURL);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw invalid();
  if (input.apiKey && (typeof input.apiKey !== "string" || input.apiKey.length > 8192)) throw invalid();
  if (previous?.encryptedApiKey && !input.apiKey && new URL(previous.baseURL).origin !== url.origin)
    throw fail(400, "更换厂商地址时请重新填写密钥");
  const encrypted = input.apiKey ? secret(ctx, provider, input.apiKey, true) : previous?.encryptedApiKey || null;
  if (!encrypted && authMode !== "none") throw invalid();
  const now = Date.now();
  const values = {
    provider,
    displayName: input.displayName || provider,
    protocol,
    capabilityProvider: input.capabilityProvider || provider,
    baseURL: url.href.replace(/\/+$/, ""),
    authMode,
    encryptedApiKey: encrypted,
    defaultModel,
    modelsJson: JSON.stringify(models),
    hiddenModelsJson: JSON.stringify(hiddenModels),
    isActive: +(input.isActive !== false),
    reasoningEnabled: +(input.reasoningEnabled !== false),
    reasoningEffort: input.reasoningEffort || null,
    concurrencyLimit: input.concurrencyLimit || 0,
    requestIntervalMs: input.requestIntervalMs || 0,
    sortOrder: input.sortOrder ?? 100,
    createdAt: previous?.createdAt || now,
    updatedAt: now,
  };
  const keys = Object.keys(values);
  db.prepare(
    `INSERT INTO providers (${keys}) VALUES (${keys.map(() => "?")}) ON CONFLICT(provider) DO UPDATE SET ${keys.map((k) => `${k}=excluded.${k}`)}`,
  ).run(...Object.values(values));
}
async function admin(ctx, res, route, input, params) {
  const { db } = ctx;
  if (route === "GET /usage")
    return ok(
      res,
      db
        .prepare(
          `SELECT userId,provider,count(*) requests,sum(statusCode BETWEEN 200 AND 299) successes,
    sum(statusCode NOT BETWEEN 200 AND 299) failures,coalesce(sum(totalTokens),0) totalTokens FROM usage_logs WHERE createdAt BETWEEN ? AND ? GROUP BY userId,provider`,
        )
        .all(Number(params.get("from") || 0), Number(params.get("to") || Date.now())),
    );
  if (route === "GET /providers") return ok(res, providers(db, true));
  if (route === "GET /model-routes") return ok(res, db.prepare("SELECT * FROM model_routes").all());
  if (route === "PUT /model-routes") {
    const list = providers(db),
      routes = input.routes || input;
    if (
      !Array.isArray(routes) ||
      routes.some(
        (r) =>
          !tasks.includes(r.taskType) ||
          !list.some((p) => p.provider === r.provider && p.models.includes(r.model)),
      ) ||
      new Set(routes.map((r) => r.taskType)).size !== routes.length
    )
      throw invalid();
    db.exec("BEGIN");
    try {
      db.exec("DELETE FROM model_routes");
      const insert = db.prepare("INSERT INTO model_routes VALUES (?,?,?,?,?,?,?,?)");
      for (const r of routes)
        insert.run(
          r.taskType,
          r.provider,
          r.model,
          r.temperature ?? 0.7,
          r.maxTokens || null,
          r.requestProtocol || "auto",
          r.structuredResponseFormat || "auto",
          Date.now(),
        );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else {
    const match = /^(PUT|DELETE|POST) \/providers\/([\w-]+)(\/test|\/fetch-models)?$/.exec(route);
    if (!match) throw fail(404, "接口不存在");
    const [, method, provider, action] = match;
    const row = db.prepare("SELECT * FROM providers WHERE provider=?").get(provider);
    if (method === "PUT" && !action) save(ctx, provider, input, row);
    else if (method === "DELETE" && !action) {
      if (db.prepare("SELECT 1 FROM model_routes WHERE provider=?").get(provider))
        throw fail(409, "请先移除关联的任务路由");
      db.prepare("DELETE FROM providers WHERE provider=?").run(provider);
    } else if (row && method === "POST" && action) {
      const test = action === "/test";
      try {
        const response = await upstream(
          ctx,
          row,
          test ? (row.protocol === "anthropic" ? "/messages" : "/chat/completions") : "/models",
          test ? { model: row.defaultModel, max_tokens: 8, messages: [{ role: "user", content: "Hi" }] } : null,
          AbortSignal.timeout(30000),
        );
        if (!response.ok) throw invalid();
        const result = await response.json();
        return ok(res, test ? true : result.data.map((m) => m.id).filter((m) => typeof m === "string"));
      } catch {
        throw fail(502, "无法连接厂商，请检查配置");
      }
    } else throw invalid();
  }
  db.prepare(
    `INSERT INTO platform_settings VALUES ('catalogVersion','1',?) ON CONFLICT(key) DO UPDATE SET valueJson=CAST(valueJson+1 AS TEXT),updatedAt=excluded.updatedAt`,
  ).run(Date.now());
  ctx.manager.broadcast();
  ok(res);
}
async function internal(ctx, req, res, path, worker) {
  const { db } = ctx;
  if (req.method === "GET" && path === "/internal/platform/catalog") return json(res, catalog(db));
  const match =
    /^\/internal\/platform\/proxy\/([\w-]+)(?:\/v1)?(\/chat\/completions|\/embeddings|\/images\/generations|\/images\/edits|\/messages|\/responses|\/models)$/.exec(
      path,
    );
  if (!match) throw fail(403, "不支持的模型接口");
  const [, provider, endpoint] = match;
  let input;
  if (req.method === "POST" && endpoint === "/images/edits") {
    const buffer = await bytes(req, 32 * 1024 * 1024);
    const form = await new Response(buffer, {
      headers: { "content-type": req.headers["content-type"] },
    }).formData();
    if (form.getAll("model").length !== 1) throw invalid();
    input = { model: form.get("model"), form };
  } else if (req.method === "POST") input = await body(req, 32 * 1024 * 1024);
  if (worker.stopping) throw fail(401, "工作区退出");
  const p = db.prepare("SELECT * FROM providers WHERE provider=? AND isActive=1").get(provider);
  if (!p) throw invalid();
  const models = JSON.parse(p.modelsJson).filter((m) => !JSON.parse(p.hiddenModelsJson).includes(m));
  if (endpoint === "/models") return json(res, { data: models.map((id) => ({ id })) });
  if (!input || !models.includes(input.model)) throw fail(403, "模型未开放");
  const start = Date.now(),
    abort = new AbortController();
  res.on("close", () => abort.abort());
  let status = 502,
    usage = {},
    tail = "";
  try {
    const response = await upstream(
      ctx,
      p,
      endpoint,
      endpoint === "/images/edits" ? input.form : input,
      AbortSignal.any([abort.signal, AbortSignal.timeout(900000)]),
      req.headers,
    );
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw fail(status, "模型请求失败");
    }
    const stream = response.headers.get("content-type")?.includes("text/event-stream");
    const patterns = [secret(ctx, provider, p.encryptedApiKey), p.baseURL];
    if (!stream) {
      const result = await response.json();
      usage = result.usage || {};
      const encoded = JSON.stringify(result);
      if (patterns.some((value) => value && encoded.includes(value))) throw invalid();
      return json(res, result);
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    await pipeline(
      guarded(response.body, patterns),
      new Transform({
        transform(chunk, enc, done) {
          const lines = (tail + chunk.toString()).split("\n");
          tail = lines.pop().slice(-65536);
          for (const line of lines)
            if (line.startsWith("data:"))
              try {
                const data = JSON.parse(line.slice(5));
                Object.assign(usage, data.message?.usage, data.usage);
              } catch {
                /* completion sentinel */
              }
          done(null, chunk);
        },
      }),
      res,
    );
  } catch {
    if (status < 400) status = 502;
    throw fail(status, "模型请求失败，请联系管理员");
  } finally {
    const prompt = usage.prompt_tokens ?? usage.input_tokens ?? null,
      completion = usage.completion_tokens ?? usage.output_tokens ?? null;
    db.prepare(
      `INSERT INTO usage_logs(userId,provider,model,requestPath,statusCode,promptTokens,completionTokens,totalTokens,durationMs,createdAt)
      SELECT id,?,?,?,?,?,?,?,?,? FROM users WHERE id=?`,
    ).run(
      provider,
      input.model,
      endpoint,
      status,
      prompt,
      completion,
      usage.total_tokens ?? (prompt === null && completion === null ? null : prompt + completion),
      Date.now() - start,
      start,
      worker.id,
    );
  }
}
module.exports = { admin, internal };
