const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { start } = require("../src/start.cjs");
const password = randomBytes(16).toString("hex");
const key = randomBytes(32).toString("hex");
test("bootstrap requires credentials", async () => {
  await assert.rejects(start({}), /MASTER_KEY/);
  await assert.rejects(
    start({
      PLATFORM_MASTER_KEY: key,
      PLATFORM_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "platform-init-")),
    }),
    /ADMIN_PASSWORD/,
  );
});
test("two real workspaces, policy and live catalog", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "platform-e2e-"));
  const app = await start({
    SystemRoot: process.env.SystemRoot,
    PLATFORM_PORT: "0",
    PLATFORM_MASTER_KEY: key,
    PLATFORM_ADMIN_PASSWORD: password,
    PLATFORM_DEBUG: "true",
    PLATFORM_DATA_DIR: dir,
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await fetch(base + "/platform-admin")).status, 200);
  assert.equal((await fetch(base + "/internal/platform/catalog")).status, 404);
  assert.equal((await fetch(base + "/api/health").then((r) => r.json())).platform, true);
  const admin = {},
    writer = {};
  async function api(account, method, url, data, status = 200, headers = {}) {
    const response = await fetch(base + "/api/" + url, {
      method,
      headers: { "content-type": "application/json", ...account, ...headers },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await response.json();
    assert.equal(response.status, status, `${url}: ${JSON.stringify(result).slice(0, 300)}`);
    if (url === "platform/auth/login" && response.ok)
      Object.assign(account, {
        cookie: response.headers.get("set-cookie").split(";")[0],
        "x-platform-user": result.data.id,
      });
    return result.data;
  }
  await api({}, "GET", "novels", null, 401);
  await api({}, "POST", "platform/auth/login", {}, 403, { origin: "https://other.invalid" });
  const a = await api(admin, "POST", "platform/auth/login", { username: "admin", password });
  await api(admin, "PATCH", `platform/admin/users/${a.id}`, { status: "disabled" }, 409);
  const b = await api(admin, "POST", "platform/admin/users", { username: "writer", password });
  await api(writer, "POST", "platform/auth/login", { username: "writer", password });
  await api(writer, "GET", "novels", null, 403);
  await api(writer, "POST", "platform/auth/change-password", {
    currentPassword: password,
    newPassword: password + "!",
  });
  await api(writer, "GET", "platform/admin/users", null, 403);
  await api(writer, "GET", "novels", null, 409, { "x-platform-user": a.id });
  const seen = [];
  let answer;
  const upstream = require("node:http").createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const input = JSON.parse(Buffer.concat(chunks));
    seen.push(req.headers.authorization);
    if (req.url.endsWith("/images/generations")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          data: [
            {
              b64_json:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            },
          ],
        }),
      );
    }
    if (input.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        "data: " +
          JSON.stringify({
            id: "mock",
            object: "chat.completion.chunk",
            model: input.model,
            choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }],
            usage: { total_tokens: 12 },
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "mock",
          object: "chat.completion",
          model: input.model,
          choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
          usage: { total_tokens: 12 },
        }),
      );
    }
  });
  upstream.listen(0, "127.0.0.1");
  await require("node:events").once(upstream, "listening");
  t.after(() => upstream.close());
  const config = {
    baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
    models: ["first", "hidden"],
    hiddenModels: ["hidden"],
    defaultModel: "first",
    apiKey: key,
  };
  await api(admin, "PUT", "platform/admin/providers/openai", config);
  const [keys, providers] = await Promise.all(
    ["settings/api-keys", "llm/providers"].map((route) => api(writer, "GET", route)),
  );
  assert.equal(keys[0].currentBaseURL, "");
  assert.deepEqual(providers.openai.models, ["first"]);
  await api(writer, "PUT", "settings/api-keys/openai", {}, 403);
  await api(writer, "POST", "settings/model-compat/openai/probe", {}, 403);
  await api(writer, "PUT", "settings/llm-selection", { provider: "openai", model: "hidden" }, 403);
  await api(writer, "PUT", "settings/llm-selection", { provider: "openai", model: "first", temperature: 1.2 });
  await api(admin, "PUT", "platform/admin/providers/openai", {
    ...config,
    models: ["first", "second"],
    defaultModel: "second",
    apiKey: "",
  });
  assert.equal((await api(writer, "GET", "settings/llm-selection")).model, "first");
  assert.equal((await api(admin, "GET", "settings/llm-selection")).model, "second");
  assert.deepEqual((await api(writer, "GET", "llm/providers")).openai.models, ["first", "second"]);
  const [genre] = await api(writer, "GET", "genres");
  const [mode] = await api(writer, "GET", "story-modes");
  answer = JSON.stringify({
    summary: "一场有关寻找与成长的旅程。",
    genreId: genre.id,
    genreReason: "符合故事主题和读者期待。",
    primaryStoryModeId: mode.id,
    primaryStoryModeReason: "适合推进主要冲突。",
    powerSystemMode: "none",
    powerSystemReason: "以人物成长推动剧情。",
    caution: "注意节奏。",
  });
  const novel = await api(
    writer,
    "POST",
    "novels",
    { title: "隔离测试作品", genreId: genre.id, primaryStoryModeId: mode.id },
    201,
  );
  assert.equal(seen[0], `Bearer ${key}`);
  await api(admin, "PUT", "platform/admin/providers/openai", { ...config, apiKey: "rotated" });
  answer = "stream-ok";
  const response = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { ...writer, "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "test" }],
      provider: "openai",
      model: "first",
      enableRag: false,
    }),
  });
  assert.match(await response.text(), /stream-ok/);
  assert.equal(seen.at(-1), "Bearer rotated");
  assert.ok((await api(admin, "GET", "platform/admin/usage"))[0].totalTokens >= 24);
  assert.match(JSON.stringify(await api(writer, "GET", "novels")), /隔离测试作品/);
  assert.doesNotMatch(JSON.stringify(await api(admin, "GET", "novels")), /隔离测试作品/);
  const manuscript = await api(
    writer,
    "POST",
    "manuscripts/imports",
    {
      title: "私人手稿",
      narrativeForm: "long_novel",
      fileBase64: Buffer.from("第一章\n只属于作者的原稿。").toString("base64"),
      fileName: "draft.txt",
      requestKey: "upload-1",
    },
    201,
  );
  const download = `${base}/api/manuscripts/${manuscript.projectId}/sources/${manuscript.sourceId}/download`;
  assert.match(await fetch(download, { headers: writer }).then((r) => r.text()), /只属于作者/);
  assert.equal((await fetch(download, { headers: admin })).ok, false);
  const task = await api(
    writer,
    "POST",
    "images/generate",
    {
      sceneType: "novel_cover",
      sceneId: novel.id,
      promptMode: "direct",
      prompt: "test",
      provider: "openai",
      model: "first",
    },
    202,
  );
  let asset;
  for (let i = 0; i < 40 && !asset; i++) {
    [asset] = await api(writer, "GET", `images/assets?sceneType=novel_cover&sceneId=${novel.id}`);
    if (!asset) await require("node:timers/promises").setTimeout(200);
  }
  if (!asset) assert.fail(JSON.stringify(await api(writer, "GET", "images/tasks/" + task.id)));
  const fileUrl = base + "/api/images/assets/" + asset.id + "/file";
  const own = await fetch(fileUrl, { headers: writer });
  assert.equal(own.status, 200);
  assert.ok((await own.arrayBuffer()).byteLength > 0);
  assert.equal((await fetch(fileUrl, { headers: admin })).status, 404);
  assert.ok(
    fs
      .readdirSync(path.join(dir, "workspaces", b.id, "storage/generated-images"), { recursive: true })
      .some((f) => f.endsWith(".png")),
  );
  assert.equal(fs.readdirSync(path.join(dir, "workspaces", a.id, "storage/generated-images")).length, 0);
  for (const user of [a, b]) {
    const file = path.join(dir, "workspaces", user.id, "data/workspace.db");
    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) n FROM APIKey").get().n, 0);
    db.close();
    assert(!fs.readFileSync(file).includes(key));
  }
  await api(admin, "POST", `platform/admin/workspaces/${a.id}/stop`, {});
  await api(admin, "PUT", "platform/admin/settings", { maxActiveWorkspaces: 1, idleTimeoutMs: 60000 });
  await api(admin, "GET", "novels");
  assert.equal((await api(admin, "GET", "platform/admin/users")).find((u) => u.id === b.id).active, false);
  assert.match(JSON.stringify(await api(writer, "GET", "novels")), /隔离测试作品/);
  await api(admin, "PATCH", `platform/admin/users/${b.id}`, { status: "disabled" });
  await api(writer, "GET", "novels", null, 401);
  assert.equal((await api(admin, "GET", "platform/admin/users")).find((u) => u.id === b.id).active, false);
});
