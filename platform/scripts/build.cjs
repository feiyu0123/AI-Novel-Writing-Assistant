const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const rootDir = path.resolve(__dirname, "../..");

function buildPlatform() {
  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const env = {
    ...process.env,
    NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=4096",
    AI_NOVEL_DATABASE_MODE: "sqlite",
    DATABASE_URL: "file:./platform-build-unused.db",
    VITE_API_BASE_URL: "/api",
    AI_NOVEL_CLIENT_BASE: "absolute",
  };
  for (const args of [
    ["--filter", "@ai-novel/shared", "build"],
    ["--filter", "@ai-novel/server", "prisma:generate"],
    ["--filter", "@ai-novel/server", "build"],
    ["--filter", "@ai-novel/client", "build"],
  ]) {
    const result = spawnSync(pnpm, args, {
      cwd: rootDir,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (result.error || result.status !== 0)
      throw new Error(`Platform build failed: ${args.join(" ")} (${result.error?.message || result.status})`);
  }
  const dir = path.join(rootDir, "platform/.build");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "workspace.sql"), migrationSql(rootDir));
}
const schemaFile = (root) => path.join(root, "server/src/prisma/schema.sqlite.prisma");
function migrationSql(rootDir) {
  const serverDir = path.join(rootDir, "server");
  const cli = require.resolve("prisma/build/index.js", { paths: [serverDir] });
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "migrate",
      "diff",
      "--config",
      "prisma.config.ts",
      "--from-empty",
      "--to-schema",
      schemaFile(rootDir),
      "--script",
    ],
    {
      cwd: serverDir,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, AI_NOVEL_DATABASE_MODE: "sqlite", DATABASE_URL: "file::memory:" },
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0 || !result.stdout.includes("CREATE TABLE"))
    throw new Error("生成 平台 SQLite 建表语句失败。");
  return result.stdout;
}

buildPlatform();
