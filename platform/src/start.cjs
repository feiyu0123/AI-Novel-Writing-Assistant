const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const { once } = require("node:events");
const { serveStatic } = require("../../demo/src/control/static.cjs");
const { fail, handle, body, bytes, json, ok } = require("./http.cjs");
const accounts = require("./accounts.cjs");
const models = require("./models.cjs");
const { createManager } = require("./workspaces.cjs");
const rootDir = path.resolve(__dirname, "../..");
function validate({ maxActiveWorkspaces, idleTimeoutMs }) {
  if (
    !Number.isInteger(maxActiveWorkspaces) ||
    maxActiveWorkspaces < 1 ||
    maxActiveWorkspaces > 128 ||
    !Number.isSafeInteger(idleTimeoutMs) ||
    idleTimeoutMs < 1000
  )
    throw fail(400, "工作区数量或空闲时间无效");
  return { maxActiveWorkspaces, idleTimeoutMs };
}
async function start(env = process.env) {
  const dir = path.resolve(rootDir, env.PLATFORM_DATA_DIR || "platform/.state");
  const db = accounts.open(dir, env);
  const settings = () =>
    validate(
      JSON.parse(
        db.prepare("SELECT valueJson FROM platform_settings WHERE key='runtime'").get()?.valueJson || "null",
      ) ?? {
        maxActiveWorkspaces: Number(env.PLATFORM_MAX_ACTIVE_WORKSPACES || 16),
        idleTimeoutMs: Number(env.PLATFORM_IDLE_TIMEOUT_MS || 1800000),
      },
    );
  settings();
  if (
    !Number.isSafeInteger(Number(env.PLATFORM_SESSION_TTL_HOURS || 168)) ||
    Number(env.PLATFORM_SESSION_TTL_HOURS || 168) <= 0
  )
    throw Error("PLATFORM_SESSION_TTL_HOURS 无效");
  const loginWindows = new Map();
  const ctx = { db, dir, env, settings };
  const internal = http.createServer(
    handle(async (req, res) => {
      const key = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] || req.headers["x-api-key"];
      const worker = ctx.manager.identify(key);
      if (!worker) throw fail(401, "工作区认证失败");
      worker.models++;
      try {
        await models.internal(ctx, req, res, req.url.split("?")[0], worker);
      } finally {
        worker.models--;
      }
    }),
  );
  internal.listen(0, "127.0.0.1");
  await once(internal, "listening");
  ctx.manager = createManager({ ...ctx, gatewayUrl: `http://127.0.0.1:${internal.address().port}` });
  const server = http.createServer(
    handle(async (req, res) => {
      const url = new URL(req.url, "http://localhost");
      const pathname = url.pathname;
      if (
        !req.url.startsWith("/") ||
        req.url.startsWith("//") ||
        pathname !== req.url.split("?")[0] ||
        pathname.includes("\\")
      )
        throw fail(400, "路径无效");
      if (/^\/(internal|demo-admin)(\/|$)/i.test(pathname)) throw fail(404, "接口不存在");
      if (!pathname.startsWith("/api/"))
        return serveStatic({ rootDir, clientDir: path.join(rootDir, "client/dist") }, req, res, pathname);
      const read = ["GET", "HEAD"].includes(req.method);
      if (
        !read &&
        req.headers.origin &&
        req.headers.origin !== (env.PLATFORM_PUBLIC_ORIGIN || `http://${req.headers.host}`)
      )
        throw fail(403, "请求来源不匹配");
      if (pathname === "/api/health")
        return json(res, { success: true, status: "ok", platform: true, data: { status: "ok" } });
      const control = pathname.startsWith("/api/platform/");
      if (pathname === "/api/platform/auth/login" && req.method === "POST") {
        const ip = req.socket.remoteAddress;
        const now = Date.now();
        const entry = loginWindows.get(ip);
        if (!entry || entry.until <= now) {
          for (const [address, item] of loginWindows) if (item.until <= now) loginWindows.delete(address);
          loginWindows.set(ip, { count: 1, until: now + 60000 });
        } else if (++entry.count > 60) throw fail(429, "登录过于频繁，请稍后重试");
      }
      const input = control && !read ? await body(req) : {};
      const current = { ...ctx, ...accounts.session(db, req) };
      const { user } = current;
      const expected = req.headers["x-platform-user"] || url.searchParams.get("platformUserId");
      if (user && expected && expected !== user.id) throw fail(409, "当前账号已切换", "PLATFORM_SESSION_CHANGED");
      if (control && !pathname.startsWith("/api/platform/admin/"))
        return accounts.auth(current, req, res, `${req.method} ${pathname.slice("/api/platform".length)}`, input);
      if (!user) throw fail(401, "请先登录");
      if (user.mustChangePassword) throw fail(403, "请修改初始密码");
      if (!read && !expected) throw fail(409, "缺少工作区标识", "PLATFORM_SESSION_CHANGED");
      if (control) {
        if (user.role !== "admin") throw fail(403, "需要管理员权限");
        const route = `${req.method} ${pathname.slice("/api/platform/admin".length)}`;
        if (route === "PUT /settings")
          db.prepare("INSERT OR REPLACE INTO platform_settings VALUES ('runtime',?,?)").run(
            JSON.stringify(validate(input)),
            Date.now(),
          );
        if (["GET /settings", "PUT /settings"].includes(route))
          return ok(res, { ...settings(), ragEnabled: env.RAG_ENABLED === "true" });
        if (/^\/api\/platform\/admin\/(users|workspaces)(\/|$)/.test(pathname))
          return accounts.admin(current, res, route, input);
        return models.admin(current, res, route, input, url.searchParams);
      }
      if (/^\/api\/(auto-director\/channel-callbacks|access|demo)(\/|$)/i.test(pathname))
        throw fail(403, "该功能由平台管理");
      await ctx.manager.proxy(req, res, current, await bytes(req, 64 * 1024 * 1024));
    }),
  );
  server.listen(Number(env.PLATFORM_PORT || 3200), env.PLATFORM_HOST || "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    await ctx.manager.close();
    internal.close();
    db.close();
    throw error;
  }
  return {
    server,
    async close() {
      server.close();
      server.closeAllConnections();
      await ctx.manager.close();
      internal.close();
      internal.closeAllConnections();
      db.close();
    },
  };
}
if (require.main === module) {
  const config = path.resolve(__dirname, "../.env");
  if (fs.existsSync(config)) process.loadEnvFile(config);
  start()
    .then((app) => {
      console.log(`[platform] http://${app.server.address().address}:${app.server.address().port}`);
      const shutdown = () => app.close().then(() => process.exit(0));
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
module.exports = { start };
