const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { randomBytes, randomUUID, createHash, scryptSync, timingSafeEqual } = require("node:crypto");
const { fail, ok } = require("./http.cjs");
const digest = (token) => createHash("sha256").update(token).digest("hex");
const cookie = "ai_novel_platform_session";
const columns = "users.id,username,displayName,role,status,mustChangePassword,users.createdAt";
function hash(password, salt = randomBytes(16).toString("base64")) {
  if (typeof password !== "string" || password.length < 8 || password.length > 256)
    throw fail(400, "密码需为 8 到 256 个字符");
  const key = scryptSync(password, Buffer.from(salt, "base64"), 64, { N: 16384, r: 8, p: 1 });
  return `scrypt:16384:8:1:${salt}:${key.toString("base64")}`;
}
function verify(row, password) {
  const saved = row?.passwordHash;
  const computed = hash(password, saved?.split(":")[4]);
  if (!saved || !timingSafeEqual(Buffer.from(computed), Buffer.from(saved)) || row.status !== "active")
    throw fail(401, "账号或密码错误");
}
function create(db, dir, { username, displayName, role = "user", password }, bootstrap = false) {
  if (
    typeof username !== "string" ||
    !/^[\p{L}\p{N}_.@-]{1,64}$/u.test(username) ||
    !["admin", "user"].includes(role)
  )
    throw fail(400, "账号或角色无效");
  if (db.prepare("SELECT 1 FROM users WHERE username=?").get(username)) throw fail(409, "账号已存在");
  const id = randomUUID(),
    now = Date.now();
  const folder = path.join(dir, "workspaces", id);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?,?,?,?)").run(
      id,
      username,
      String(displayName || username).slice(0, 80),
      hash(password),
      role,
      "active",
      bootstrap ? 0 : 1,
      now,
      now,
    );
    db.prepare("INSERT INTO workspaces VALUES (?,?,?,?,?,?)").run(
      id,
      id,
      `${id}/data/workspace.db`,
      `ai_novel_u_${id.replaceAll("-", "_")}`,
      now,
      now,
    );
    for (const sub of ["data", "tmp", "storage/generated-images", "logs"])
      fs.mkdirSync(path.join(folder, sub), { recursive: true, mode: 0o700 });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return db.prepare(`SELECT ${columns} FROM users WHERE id=?`).get(id);
}
function open(dir, env) {
  if ((env.PLATFORM_MASTER_KEY?.trim().length || 0) < 32) throw Error("PLATFORM_MASTER_KEY 至少需要 32 个字符");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, "platform.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
    if (db.prepare("PRAGMA user_version").get().user_version > 1) throw Error("平台数据库版本过高");
    db.exec(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8") + "\nPRAGMA user_version=1;");
    if (!db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
      if (!(env.PLATFORM_ADMIN_PASSWORD?.length >= 8))
        throw Error("首次启动需设置 PLATFORM_ADMIN_PASSWORD（至少 8 个字符）");
      create(
        db,
        dir,
        { username: env.PLATFORM_ADMIN_USERNAME || "admin", password: env.PLATFORM_ADMIN_PASSWORD, role: "admin" },
        true,
      );
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
function session(db, req) {
  const token = req.headers.cookie
    ?.split(/;\s*/)
    .find((s) => s.startsWith(cookie + "="))
    ?.slice(cookie.length + 1);
  if (!token) return {};
  const row = db
    .prepare(
      `SELECT ${columns},sessions.id sid,expiresAt,lastSeenAt FROM users JOIN sessions ON users.id=userId WHERE tokenHash=? AND status='active' AND expiresAt>?`,
    )
    .get(digest(token), Date.now());
  if (!row) return {};
  const { sid, expiresAt, lastSeenAt, ...user } = row;
  if (lastSeenAt < Date.now() - 60000)
    db.prepare("UPDATE sessions SET lastSeenAt=? WHERE id=?").run(Date.now(), sid);
  return { user, sid, expiresAt };
}
function auth(ctx, req, res, route, input) {
  const { db, user, sid, env } = ctx;
  const setCookie = (token, ttl) =>
    res.setHeader(
      "set-cookie",
      `${cookie}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ttl}${env.PLATFORM_COOKIE_SECURE === "true" || env.PLATFORM_PUBLIC_ORIGIN?.startsWith("https:") ? "; Secure" : ""}`,
    );
  if (route === "GET /status") return ok(res, { platform: true, authenticated: !!user, user });
  if (route === "POST /auth/login") {
    const account = db
      .prepare(`SELECT ${columns},passwordHash FROM users WHERE username=?`)
      .get(String(input.username));
    verify(account, input.password);
    const token = randomBytes(32).toString("base64url"),
      now = Date.now(),
      ttl = Number(env.PLATFORM_SESSION_TTL_HOURS || 168) * 3600;
    db.prepare("DELETE FROM sessions WHERE expiresAt<=? OR id=?").run(now, sid || "");
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?)").run(
      randomUUID(),
      account.id,
      digest(token),
      now,
      now + ttl * 1000,
      now,
    );
    setCookie(token, ttl);
    delete account.passwordHash;
    return ok(res, account);
  }
  if (!user) throw fail(401, "请登录");
  if (route === "GET /auth/me") return ok(res, user);
  if (route === "POST /auth/logout") {
    db.prepare("DELETE FROM sessions WHERE id=?").run(sid);
    setCookie("", 0);
    return ok(res);
  }
  if (route === "POST /auth/change-password") {
    verify(db.prepare("SELECT * FROM users WHERE id=?").get(user.id), input.currentPassword);
    if (input.currentPassword === input.newPassword) throw fail(400, "请设置不同的新密码");
    db.prepare("UPDATE users SET passwordHash=?,mustChangePassword=0,updatedAt=? WHERE id=?").run(
      hash(input.newPassword),
      Date.now(),
      user.id,
    );
    db.prepare("DELETE FROM sessions WHERE userId=? AND id<>?").run(user.id, sid);
    return ok(res);
  }
  throw fail(404, "接口不存在");
}
async function admin(ctx, res, route, input) {
  const { db, manager, dir } = ctx;
  if (route === "GET /users")
    return ok(
      res,
      db
        .prepare(`SELECT ${columns},lastActiveAt FROM users JOIN workspaces ON users.id=userId`)
        .all()
        .map((u) => ({
          ...u,
          active: manager.active(u.id),
          bytes:
            fs.statSync(path.join(dir, "workspaces", u.id, "data/workspace.db"), { throwIfNoEntry: false })
              ?.size || 0,
        })),
    );
  if (route === "POST /users") return ok(res, create(db, dir, input));
  const match = /^(POST|PATCH|DELETE) \/(users|workspaces)\/([\w-]+)(\/reset-password|\/stop)?$/.exec(route);
  if (!match) throw fail(404, "接口不存在");
  const id = match[3],
    row = db.prepare("SELECT * FROM users WHERE id=?").get(id);
  if (!row) throw fail(404, "账号不存在");
  if (route === `POST /workspaces/${id}/stop`) {
    await manager.stop(id, input.force === true);
    return ok(res);
  }
  if (route === `POST /users/${id}/reset-password`) {
    db.prepare("UPDATE users SET passwordHash=?,mustChangePassword=1,updatedAt=? WHERE id=?").run(
      hash(input.password),
      Date.now(),
      id,
    );
  } else {
    const remove = route === `DELETE /users/${id}`;
    if (!remove && route !== `PATCH /users/${id}`) throw fail(404, "接口不存在");
    const status = remove ? "disabled" : (input.status ?? row.status),
      role = input.role ?? row.role;
    if (!["active", "disabled"].includes(status) || !["admin", "user"].includes(role))
      throw fail(400, "角色或状态无效");
    if (
      (role !== "admin" || status !== "active") &&
      !db.prepare("SELECT 1 FROM users WHERE role='admin' AND status='active' AND id<>?").get(id)
    )
      throw fail(409, "请保留至少一个可用管理员");
    db.prepare("UPDATE users SET displayName=?,status=?,role=?,updatedAt=? WHERE id=?").run(
      String(input.displayName || row.displayName).slice(0, 80),
      status,
      role,
      Date.now(),
      id,
    );
    if (status === "active" && row.role === role) return ok(res);
    if (remove) db.prepare("DELETE FROM users WHERE id=?").run(id);
  }
  db.prepare("DELETE FROM sessions WHERE userId=?").run(id);
  await manager.stop(id, true);
  if (match[1] === "DELETE") {
    // Retain a recoverable copy; never reuse the UUID for a recreated account.
    fs.mkdirSync(path.join(dir, "archive"), { recursive: true });
    fs.renameSync(path.join(dir, "workspaces", id), path.join(dir, "archive", id));
  }
  ok(res);
}
module.exports = { open, session, admin, auth };
