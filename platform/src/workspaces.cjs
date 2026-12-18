const { randomBytes, randomUUID } = require("node:crypto");
const path = require("node:path");
const { fork } = require("node:child_process");
const { createChildStderrForwarder } = require("../../demo/src/sandboxes/runtime.cjs");
const { proxyRequest } = require("../../demo/src/control/proxy.cjs");
const { fail } = require("./http.cjs");
const token = () => randomBytes(32).toString("base64url");
function createManager({ db, dir, env, gatewayUrl, settings }) {
  const workers = new Map();
  let closing = false;
  function start(id) {
    const row = db.prepare("SELECT * FROM workspaces WHERE userId=?").get(id);
    if (!row || closing) throw fail(503, "无法启动工作区");
    const cwd = path.join(dir, "workspaces", id),
      tmp = path.join(cwd, "tmp");
    const accessToken = token(),
      internal = token();
    const allow = ["SystemRoot", "WINDIR", "LANG", "LC_ALL", "TZ"];
    if (env.RAG_ENABLED === "true")
      allow.push("QDRANT_URL", "QDRANT_API_KEY", "EMBEDDING_PROVIDER", "EMBEDDING_MODEL", "EMBEDDING_VERSION");
    const child = fork(path.join(__dirname, "child.cjs"), [], {
      cwd,
      execArgv: [],
      silent: true,
      env: {
        ...Object.fromEntries(allow.filter((k) => env[k]).map((k) => [k, env[k]])),
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: "0",
        ALLOW_LAN: "false",
        DOTENV_CONFIG_PATH: require("node:os").devNull,
        AI_NOVEL_DEPLOYMENT: "workspace",
        AI_NOVEL_DATABASE_MODE: "sqlite",
        AI_NOVEL_RUNTIME: "web",
        AI_NOVEL_APP_DATA_DIR: cwd,
        AI_NOVEL_WORKSPACE_DIR: cwd,
        AI_NOVEL_WORKSPACE_USER_ID: id,
        DATABASE_URL: `file:${path.join(dir, "workspaces", row.databasePath)}`,
        AI_NOVEL_ACCESS_TOKEN: accessToken,
        AI_NOVEL_PLATFORM_INTERNAL_TOKEN: internal,
        AI_NOVEL_PLATFORM_GATEWAY_URL: gatewayUrl,
        IMAGE_STORAGE_DRIVER: "local",
        TEMP: tmp,
        TMP: tmp,
        TMPDIR: tmp,
        RAG_ENABLED: env.RAG_ENABLED === "true" ? "true" : "false",
        RAG_DEFAULT_TENANT: id,
        QDRANT_COLLECTION: row.qdrantCollection,
      },
    });
    const worker = { child, id, accessToken, internal, last: Date.now(), requests: 0, models: 0 };
    workers.set(id, worker);
    child.stdout.resume();
    const logs = createChildStderrForwarder({ id }, (line) => {
      if (!worker.port || env.PLATFORM_DEBUG === "true")
        console.warn(
          line
            .replace("[demo] sandbox", "[platform] workspace")
            .replaceAll(accessToken, "***")
            .replaceAll(internal, "***")
            .replaceAll(env.QDRANT_API_KEY || internal, "***"),
        );
    });
    child.stderr.on("data", (chunk) => logs.push(chunk));
    worker.exit = new Promise((resolve) =>
      child.once("close", () => {
        workers.delete(id);
        resolve();
      }),
    );
    worker.ready = new Promise((resolve, reject) => {
      const failed = () => reject(fail(503, "工作区启动失败，请联系管理员"));
      const timer = setTimeout(() => {
        child.kill();
        failed();
      }, 90000);
      child.on("error", failed);
      worker.exit.then(() => {
        clearTimeout(timer);
        failed();
      });
      child.on("message", (m) => {
        if (m.type === "ready") {
          clearTimeout(timer);
          worker.port = m.port;
          resolve();
        }
      });
    });
    return worker;
  }
  const available = (w) => w.port && !w.requests && !w.models && !w.stopping;
  async function stop(id, force = false) {
    const w = workers.get(id);
    if (!w) return;
    if (w.stopping) return w.exit;
    if (!force) {
      const busy = fail(409, "工作区正在使用");
      if (!available(w)) throw busy;
      const stamp = w.last,
        probe = randomUUID();
      const idle = await new Promise((resolve) => {
        const done = (value) => {
          clearTimeout(timer);
          w.child.off("message", receive);
          resolve(value);
        };
        const receive = (m) => {
          if (m.type === "idle" && m.id === probe) done(m.idle);
        };
        const timer = setTimeout(() => done(false), 2500);
        w.child.on("message", receive);
        w.child.send({ type: "idle", id: probe }, (err) => {
          if (err) done(false);
        });
      });
      if (!idle || !available(w) || w.last !== stamp) throw busy;
    }
    w.stopping = true;
    if (w.child.connected) w.child.send({ type: "shutdown" }, () => {});
    const timer = setTimeout(() => w.child.kill(), force ? 1000 : 5000);
    await w.exit;
    clearTimeout(timer);
  }
  async function proxy(req, res, ctx, buffer) {
    const id = ctx.user.id;
    if (!workers.has(id) && workers.size >= settings().maxActiveWorkspaces) {
      for (const w of [...workers.values()].filter(available).sort((a, b) => a.last - b.last)) {
        try {
          await stop(w.id);
          break;
        } catch {
          /* try next */
        }
      }
    }
    if (!workers.has(id) && workers.size >= settings().maxActiveWorkspaces)
      throw fail(503, "工作区繁忙，请稍后再试", "PLATFORM_CAPACITY_BUSY");
    const valid = () => db.prepare("SELECT 1 FROM sessions WHERE id=? AND expiresAt>?").get(ctx.sid, Date.now());
    if (!valid()) throw fail(401, "请登录");
    const w = workers.get(id) || start(id);
    if (w.stopping) throw fail(503, "工作区正在关闭");
    w.requests++;
    const release = () => {
      w.requests--;
      w.last = Date.now();
    };
    try {
      await w.ready;
      if (w.stopping || !valid()) throw fail(401, "会话已失效");
      db.prepare("UPDATE workspaces SET lastActiveAt=? WHERE userId=?").run(Date.now(), id);
    } catch (error) {
      release();
      throw error;
    }
    proxyRequest(req, res, { ...w, release }, ctx.expiresAt, req.url, buffer);
  }
  const timer = setInterval(() => {
    for (const w of workers.values())
      if (available(w) && Date.now() - w.last > settings().idleTimeoutMs) void stop(w.id).catch(() => {});
  }, 60000);
  return {
    proxy,
    stop,
    active: (id) => workers.has(id),
    identify: (key) => [...workers.values()].find((w) => !w.stopping && w.internal === key),
    broadcast() {
      for (const w of workers.values())
        if (w.child.connected) w.child.send({ type: "platform-catalog-updated" }, () => {});
    },
    async close() {
      closing = true;
      clearInterval(timer);
      await Promise.all([...workers.keys()].map((id) => stop(id, true)));
    },
  };
}
module.exports = { createManager };
