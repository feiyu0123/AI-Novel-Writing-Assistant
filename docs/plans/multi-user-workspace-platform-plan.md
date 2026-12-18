# 多用户独立工作区平台开发方案

## 1. 元信息与文档定位

- **编制日期**：2026-12-18
- **代码基线**：`main` 分支，提交 `9b0f796116d3b55440ac4d4403a5f47066e81b78`
- **文档性质**：可直接指导分阶段编码与验收的工程设计文档（非运行态 Wiki；待方案落地稳定后，再将长期边界沉淀到 `docs/wiki/`）。
- **与现有方案的关系**：
  - [共享数据库 SaaS 多用户隔离演进方案](./saas-demo-multi-user-plan.md)：面向大规模共享库 SaaS 的表级租户化演进方向，不作为本方案前置条件。
  - [公开写作 Demo](../../demo/README.md) 与 [Demo 沙盒运行契约](../wiki/workflows/demo-sandbox-runtime.md)：本方案**沿用其已验证的进程与目录隔离模式**，但面向**固定账号的内部团队/私有部署**，独立建设 `platform/` 控制面，**不破坏现有 `demo/`、单用户 Web 及桌面版行为**。

---

## 2. 需求目标与范围边界

### 2.1 本轮目标

1. **一户一独立工作区**：每个用户拥有独立的工作区目录，包含专属 SQLite 数据库（`workspace.db`）、图片与附件目录、日志目录与临时目录；任何用户的创作、拆书、知识库、短剧、漫画等改动互不影响。
2. **功能模块平行全开放**：所有用户使用同一套完整功能（小说创作、自动导演、拆书、手稿导入、知识库、世界观、人物、大纲、风格引擎、短剧、漫画、市场雷达等），数据完全平行隔离。
3. **平台统一管理账号与模型密钥**：
   - 平台维护独立的控制库 `platform.sqlite`，集中管理用户账号、登录会话、工作区映射、模型供应商、加密 API Key、开放模型列表、默认任务路由与调用用量日志。
   - **仅管理员可在后台创建和管理账号**（无自助注册、无邀请码）。
   - **密钥彻底不下发给用户**：上游 API Key 仅存放在平台网关进程内，不写入用户 SQLite、不进入子进程环境变量、不返回给浏览器。
4. **普通用户的模型权限**：可从平台开放的模型列表中自主切换当前使用的模型，但**看不到也改不了** API Key、Base URL、供应商配置与平台默认任务路由。
5. **目标并发规模**：1–15 人同时在线活跃（单机部署，总注册人数主要受磁盘空间限制）。
6. **零破坏兼容**：现有 `pnpm dev`（单用户 Web）、桌面版（Electron）与 `pnpm start:demo` 保持原有行为不变。

### 2.2 本轮非目标（留作二期扩展）

- 自助注册、邀请码、邮箱验证、OAuth/OIDC/LDAP/SSO。
- 跨用户共享作品、组织/团队空间、多人实时协作编辑。
- 生图模型、短剧配音（TTS）、视频生成的内部代理托管（本轮聚焦完整文本 LLM；上述能力后续可沿用同一套代理网关接入）。
- 外部通知渠道（飞书、钉钉、企微 webhook 回调）：公用单一回调路径无法携带用户会话，平台模式首版默认关闭。
- 按用户/全站额度扣费与拦截（首版仅落 `usage_logs` 供查看审计）。
- 50+ 并发活跃用户或多机分布式部署。

---

## 3. 架构选型与现状依据

### 3.1 为什么采用「控制面网关 + 按需独立子进程」

当前主服务端（`server/src/`）是单租户进程模型：
- [prisma.ts](../../server/src/db/prisma.ts) 的全局单例在 `server/src/` 中有 396 处直接引用。
- [factory.ts](../../server/src/llm/factory.ts) 维护进程级 `providerSecrets` 缓存与限流器。
- [app.ts](../../server/src/app.ts) 启动了全局 `novelEventBus` 与多个同进程后台 Worker（`DirectorWorker`、`directorNextWorker`、`novelSideEffectWorker`、`ragWorker`、`manuscriptWorker`、`shortStoryProductionService` 等）。

| 路线 | 改动量 | 隔离可靠性 | 内存开销 | 结论 |
| --- | --- | --- | --- | --- |
| 共享表 + 全量 `tenantId` | 极大（190+ 模型与全部查询/缓存/Worker） | 依赖逐点审计，易遗漏 | 最低 | 不适合 1–15 人内部团队快速落地 |
| 共享进程 + ALS 动态切 SQLite | 大（需重写缓存、事件总线、所有 Worker 调度） | 中 | 低 | 维护成本高，易与主线漂移 |
| **控制面网关 + 每活跃用户按需子进程** | **小（复用现有 `demo/` 模式与完整 `server/`）** | **高（进程、DB、文件、Worker、事件天然隔离）** | 中（约 150–300 MB/活跃用户） | **本方案采用** |

> 容量参考：按单活跃子进程 200–300 MB 估算，15 人同时活跃约需 3–4.5 GB 内存（叠加网关与系统开销，建议服务器内存 ≥ 8 GB）。空闲且无持久化后台任务的子进程自动回收释放内存。

### 3.2 向量库（Qdrant）隔离策略

- 文本分块与元数据（`KnowledgeChunk`）存于各自 `workspace.db`；向量检索依赖外部 **Qdrant** HTTP 服务。
- [VectorStoreService.ts](../../server/src/services/rag/VectorStoreService.ts) 第 60–62 行按 `QDRANT_COLLECTION` 拼接集合路径；[rag.ts](../../server/src/routes/rag.ts) 第 16、34 行当前允许 `POST /api/rag/reindex` 从请求体传入 `tenantId`。
- **选型结论**：部署 **1 个共享 Qdrant 实例**，为**每个用户分配独立 Collection**（命名 `ai_novel_u_<userId>`），同时把子进程的 `RAG_DEFAULT_TENANT` 锁死为 `<userId>` 并在路由策略中忽略/覆盖请求体里的 `tenantId`。
  - 相比共用 Collection + `tenantId`：运维成本相同，但物理分集合，删除/重置用户可直接删集合，且杜绝任何接口漏传 `tenantId` 导致的跨用户召回或删除；1–50 个 Collection 对 Qdrant 无压力。
  - 若宿主机暂未部署 Qdrant，配置 `RAG_ENABLED=false` 即可，不影响其它任何模块（含知识库正文存储与拆书）。
  - Embedding 模型与 Qdrant 连接地址/API Key 均由平台统一配置，普通用户不可修改。

### 3.3 与现有 `demo/` 的差异对照

| 维度 | 现有 `demo/` | 本方案 `platform/` |
| --- | --- | --- |
| 用户身份 | 匿名高熵 Cookie 访客 | 用户名 + 密码（管理员创建），`admin` / `user` 角色 |
| 数据生命周期 | 默认 24 小时过期 | 长期持久保存（仅管理员可显式删除） |
| 数据库初始化与升级 | 冻结模板库，结构变更拒绝打开 | 走标准 `ensureRuntimeDatabaseReady()`，升级自动迁移 |
| 开放功能 | 仅核心小说创作（禁用 RAG/拆书/短剧/漫画等） | 除外部通知回调与平台设置外，**平行全开放** |
| 模型形态 | 单一 OpenAI 兼容模型（或浏览器 BYOK 按次授权） | 多供应商（OpenAI 兼容 + Anthropic + 自定义）+ 多模型列表 + 任务路由 |
| 忙闲探测 | 仅检查 6 张核心表 | 覆盖全部启用的后台任务表（含 RAG/拆书/手稿/短剧/漫画/市场雷达） |

### 3.4 系统拓扑

```text
浏览器（普通用户 / 管理员）
  │  HTTPS / HTTP（同源 Cookie: ai_novel_platform_session）
  ▼
Platform 控制面网关（platform/src/start.cjs，如 127.0.0.1:3200）
  ├── 静态资源（client/dist）
  ├── 认证接口（/api/platform/auth/*、/api/platform/status、/api/health）
  ├── 管理后台接口（/api/platform/admin/*，仅 role=admin）
  ├── 业务代理（/api/*，含 HTTP 与 SSE，剥离浏览器 Cookie，改用子进程内部 token）
  │     └── 127.0.0.1:<随机端口> ──► 用户专属 server 子进程（AI_NOVEL_DEPLOYMENT=workspace）
  │                                    ├── workspaces/<userId>/data/workspace.db
  │                                    ├── workspaces/<userId>/storage/generated-images
  │                                    ├── workspaces/<userId>/logs & tmp
  │                                    └── Qdrant Collection: ai_novel_u_<userId>（可选）
  └── 内部模型网关（/internal/platform/*，仅监听 loopback，校验子进程内部 token）
        ├── GET  /internal/platform/catalog          （脱敏供应商、开放模型、默认路由）
        └── ALL  /internal/platform/proxy/:provider/*（注入解密后的上游 Key 转发 + SSE + 记用量）
              └── platform.sqlite（users / sessions / workspaces / providers / model_routes / usage_logs）
```

---

## 4. 目录与磁盘布局

### 4.1 仓库新增/改动目录

遵循仓库架构约束（不散落无归属的平铺文件，单文件控制在 1,200 行以内）：

```text
platform/                                  # 新增：平台控制面（Node 24 CJS，风格对齐 demo/）
  .env.example
  README.md
  scripts/
    build.cjs                              # 构建 shared + SQLite Prisma + server + client
    dev.cjs                                # 本地开发联动脚本
  src/
    start.cjs                              # 入口：加载配置、初始化控制库、启动 HTTP 服务与回收定时
    config.cjs                             # 环境变量解析与强校验
    crypto.cjs                             # scrypt 密码哈希、AES-256-GCM 密钥加解密、token 摘要
    db/
      store.cjs                            # platform.sqlite 初始化与 schema 版本迁移
      users.cjs                            # 用户与会话 CRUD
      workspaces.cjs                       # 工作区元信息 CRUD
      models.cjs                           # 供应商、模型路由、平台设置、用量 CRUD
    http/
      server.cjs                           # 路由分发、同源校验、静态资源托管、错误响应
      auth.cjs                             # Cookie 解析/签发、登录/退出/改密/会话鉴权
      admin.cjs                            # /api/platform/admin/* 管理接口
      proxy.cjs                            # HTTP & SSE 反向代理到用户子进程
    gateway/
      internal.cjs                         # /internal/platform/catalog 与 /proxy/:provider/*
      upstream.cjs                         # 上游协议转发（OpenAI 兼容 / Anthropic）、流式 usage 采集、脱敏
      ssrf.cjs                             # 上游 URL 校验（按需允许内网/本地模型，默认受配置控制）
    workspaces/
      manager.cjs                          # 工作区目录创建、并发拉起合并、活跃池、LRU 空闲回收
      runtime.cjs                          # fork 子进程、最小化环境变量、stderr 脱敏转发、IPC
      child.cjs                            # 子进程启动包装、.runtime-lease.sqlite 锁、idle 应答、目录刷新 IPC
  tests/                                   # node:test 自动化测试

server/src/platform/deployment/workspace/  # 新增：服务端 workspace 模式适配
  index.ts                                 # 门面导出
  config.ts                                # isWorkspaceMode()、workspaceRoot()、runtimeCapabilities()、校验
  environment.ts                           # 跳过 dotenv/config，校验必需环境变量
  catalog.ts                               # 内存缓存 + 向网关拉取脱敏目录与默认路由 + IPC 失效
  secretStore.ts                           # PlatformSecretStore（实现 SecretStore 接口）
  http.ts                                  # workspaceRequestPolicy 权限与脱敏中间件
  activity.ts                              # isWorkspaceBusy() 与在途模型请求计数

client/src/
  lib/platformSession.ts                   # 新增：platform 模式下 userId 命名空间、409 刷新、切换清理
  components/layout/AccessTokenGate.tsx    # 修改：支持 platform=true 的用户名+密码登录页
  components/layout/Sidebar.tsx            # 修改：显示当前用户、改密/退出、admin 管理后台入口
  pages/settings/                          # 修改：providerSettings=false 时仅保留模型切换与个人偏好
  pages/platformAdmin/                     # 新增：管理后台页面（用户与工作区 / 模型与路由 / 系统与用量）
```

> **服务端已有文件的最小修改点**：
> - `server/src/platform/deployment/demo/environment.ts`：同时判断 `isWorkspaceMode()` 跳过 `dotenv/config`。
> - `server/src/runtime/appPaths.ts`：`resolveDataRoot`、`resolveLogsRoot`、`resolveGeneratedImagesRoot` 在 `isWorkspaceMode()` 下指向 `workspaceRoot()`。
> - `server/src/db/prisma.ts`：复用标准 SQLite 路径与 WAL 配置（无需 demo 只读或 `max_page_count` 截断）。
> - `server/src/services/settings/secretStore/index.ts`：`isWorkspaceMode()` 时导出 `PlatformSecretStore`。
> - `server/src/llm/factory.ts`：支持 `capabilityProvider` 判定能力特性而不依赖真实 `baseURL`。
> - `server/src/llm/modelRouter.ts`：`isWorkspaceMode()` 时从平台目录读取默认 `modelRoutes`。
> - `server/src/app.ts`：挂载 `workspaceRequestPolicy`；在 `isWorkspaceMode()` 下跳过 `feishuChannel.start()` 与 `initializeRagSettingsCompatibility()`；导出或暴露关闭与目录刷新钩子。
> - `server/src/config/rag.ts`：`isWorkspaceMode()` 下正常读取平台注入的 `RAG_ENABLED` / `QDRANT_*` / `RAG_DEFAULT_TENANT`。

### 4.2 运行时数据目录布局

```text
<PLATFORM_DATA_DIR>/                       # 默认 platform/.state（生产建议挂独立持久卷，权限 0700）
  platform.sqlite                          # 平台控制库（WAL 模式）
  platform.sqlite-wal
  platform.sqlite-shm
  workspaces/
    <userId>/
      .runtime-lease.sqlite                # 单所有权进程锁（防止旧网关与新网关重叠拉起）
      data/
        workspace.db                       # 该用户专属业务 SQLite
        workspace.db-wal
        workspace.db-shm
      storage/
        generated-images/                  # 图片、漫画/短剧/封面等本地附件
      logs/                                # 该用户子进程日志
      tmp/                                 # TEMP / TMP / TMPDIR
```

---

## 5. 平台控制库 Schema（`platform.sqlite`）

使用 Node 24 内置 `node:sqlite`（`DatabaseSync`），与 [registry.cjs](../../demo/src/control/registry.cjs) 保持一致，避免新增原生依赖。打开连接时统一执行：

```sql
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
```

### 5.1 建表 DDL（版本 `user_version = 1`）

```sql
CREATE TABLE IF NOT EXISTS users (
  id                  TEXT PRIMARY KEY,              -- UUID (crypto.randomUUID)
  username            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  displayName         TEXT NOT NULL,
  passwordHash        TEXT NOT NULL,                 -- scrypt:<N>:<r>:<p>:<salt_b64>:<hash_b64>
  role                TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  status              TEXT NOT NULL CHECK (status IN ('active', 'disabled')) DEFAULT 'active',
  mustChangePassword  INTEGER NOT NULL DEFAULT 0,    -- 0/1，管理员重置密码时可置 1
  createdAt           INTEGER NOT NULL,              -- Unix ms
  updatedAt           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id                  TEXT PRIMARY KEY,
  userId              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tokenHash           TEXT NOT NULL UNIQUE,          -- SHA-256 hex，不存明文 token
  createdAt           INTEGER NOT NULL,
  expiresAt           INTEGER NOT NULL,
  lastSeenAt          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(userId);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expiresAt);

CREATE TABLE IF NOT EXISTS workspaces (
  userId              TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  directory           TEXT NOT NULL UNIQUE,          -- 相对 PLATFORM_DATA_DIR/workspaces 或规范化绝对路径
  databasePath        TEXT NOT NULL UNIQUE,
  qdrantCollection    TEXT NOT NULL UNIQUE,          -- ai_novel_u_<userId_sanitized>
  createdAt           INTEGER NOT NULL,
  lastActiveAt        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  provider            TEXT PRIMARY KEY,              -- 如 deepseek / openai / anthropic / custom-<slug>
  displayName         TEXT NOT NULL,
  protocol            TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'anthropic')),
  capabilityProvider  TEXT NOT NULL,                 -- 供子进程判定能力/思考特性，如 deepseek / openai / anthropic
  baseURL             TEXT NOT NULL,                 -- 上游真实地址（仅网关可见，不下发给普通用户）
  authMode            TEXT NOT NULL CHECK (authMode IN ('bearer', 'x-api-key', 'none')) DEFAULT 'bearer',
  encryptedApiKey     TEXT,                          -- v1:<iv_b64>:<tag_b64>:<cipher_b64>，authMode=none 时可为空
  defaultModel        TEXT NOT NULL,
  modelsJson          TEXT NOT NULL DEFAULT '[]',    -- JSON string[]，上游可用模型列表
  hiddenModelsJson    TEXT NOT NULL DEFAULT '[]',    -- JSON string[]，不向普通用户开放的模型
  isActive            INTEGER NOT NULL DEFAULT 1,
  reasoningEnabled    INTEGER NOT NULL DEFAULT 1,
  reasoningEffort     TEXT,                          -- low / high / max / NULL
  concurrencyLimit    INTEGER NOT NULL DEFAULT 0,    -- 0 表示不限
  requestIntervalMs   INTEGER NOT NULL DEFAULT 0,
  sortOrder           INTEGER NOT NULL DEFAULT 100,
  createdAt           INTEGER NOT NULL,
  updatedAt           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_routes (
  taskType                  TEXT PRIMARY KEY,        -- 与 server/src/llm/modelRouter.ts 中 MODEL_ROUTE_TASK_TYPES 对齐
  provider                  TEXT NOT NULL REFERENCES providers(provider) ON DELETE RESTRICT,
  model                     TEXT NOT NULL,
  temperature               REAL NOT NULL DEFAULT 0.7,
  maxTokens                 INTEGER,
  requestProtocol           TEXT NOT NULL DEFAULT 'auto',
  structuredResponseFormat  TEXT NOT NULL DEFAULT 'auto',
  updatedAt                 INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key                 TEXT PRIMARY KEY,              -- 如 runtime / rag / catalogVersion
  valueJson           TEXT NOT NULL,
  updatedAt           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  userId              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL,
  model               TEXT,
  requestPath         TEXT NOT NULL,
  statusCode          INTEGER NOT NULL,
  promptTokens        INTEGER,
  completionTokens    INTEGER,
  totalTokens         INTEGER,
  durationMs          INTEGER NOT NULL,
  createdAt           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_user_time ON usage_logs(userId, createdAt);
CREATE INDEX IF NOT EXISTS idx_usage_time ON usage_logs(createdAt);
```

### 5.2 加密与哈希规范

- **密码哈希**：`crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })`，随机 16 字节 salt；校验使用 `crypto.timingSafeEqual`。
- **API Key 加密**：从 `PLATFORM_MASTER_KEY` 派生/校验 32 字节密钥，采用 `aes-256-gcm`，每次写入生成随机 12 字节 IV，并传入 `provider` 作为 AAD，密文格式 `v1:<iv_b64>:<tag_b64>:<cipher_b64>`。启动时若 `PLATFORM_MASTER_KEY` 缺失或长度不足（< 32 字符），网关拒绝启动。
- **会话与内部 token**：`crypto.randomBytes(32).toString("base64url")`，控制库仅存 `sha256` 摘要。

### 5.3 首次启动管理员引导

- 当 `users` 表为空时，读取 `PLATFORM_ADMIN_USERNAME`（默认 `admin`）与 `PLATFORM_ADMIN_PASSWORD` 创建初始 `admin` 账号。
- 若 `users` 表为空且未提供 `PLATFORM_ADMIN_PASSWORD`（或长度 < 8），网关拒绝启动并给出明确提示。
- `users` 表非空后，忽略这两个环境变量，避免重启覆盖管理员密码。

---

## 6. 核心运行契约

### 6.1 认证、会话与浏览器状态隔离

- **Cookie**：`ai_novel_platform_session`，`HttpOnly`、`SameSite=Lax`、`Path=/`，公网或 `PLATFORM_COOKIE_SECURE=true` 时加 `Secure`。
- **写请求同源校验**：`POST/PUT/PATCH/DELETE` 校验 `Origin`（若存在）与 `PLATFORM_PUBLIC_ORIGIN` 或请求 `Host` 一致，防 CSRF。
- **禁用/删除账号即时生效**：
  - 每次请求校验 `sessions` 未过期且关联 `users.status === 'active'`。
  - 管理员禁用或删除用户时，立即删除其全部 `sessions` 并向该用户活跃子进程发送 `shutdown`。
- **跨标签与换账号清理**：
  - 参考 [demoSession.ts](../../client/src/lib/demoSession.ts)，新建 `client/src/lib/platformSession.ts` 维护当前 `userId` 命名空间，在 `/api/*` 请求附加 `X-Platform-User`（SSE 附 `?platformUserId=`）。网关发现与当前 Cookie 指向的用户不一致时返回 `409 { code: "PLATFORM_SESSION_CHANGED" }`，触发前端重载。
  - 登录/退出/切换账号时清空 React Query 缓存，并按 `userId` 分区或清理 `localStorage` 与 `client/src/store/chatStore.ts` 的 IndexedDB 聊天记录，避免共用浏览器时串看到上一账号的本地缓存。

### 6.2 子进程生命周期与环境变量白名单

- **最小化环境变量**：`fork` 子进程时**不继承** `process.env` 全部内容，仅透传：
  - 系统基础变量：`SystemRoot`、`WINDIR`、`LANG`、`LC_ALL`、`TZ`。
  - 运行模式：`NODE_ENV=production`、`HOST=127.0.0.1`、`PORT=0`、`ALLOW_LAN=false`、`AI_NOVEL_DEPLOYMENT=workspace`、`AI_NOVEL_RUNTIME=web`、`AI_NOVEL_DATABASE_MODE=sqlite`、`DOTENV_CONFIG_PATH=<os.devNull>`。
  - 工作区路径：`AI_NOVEL_WORKSPACE_DIR=<dir>`、`AI_NOVEL_WORKSPACE_USER_ID=<userId>`、`DATABASE_URL=file:<dbPath>`、`IMAGE_STORAGE_DRIVER=local`、`TEMP/TMP/TMPDIR=<dir>/tmp`。
  - 内部鉴权与网关：`AI_NOVEL_ACCESS_TOKEN=<随机内部访问 token>`、`AI_NOVEL_PLATFORM_GATEWAY_URL=http://127.0.0.1:<gatewayPort>`、`AI_NOVEL_PLATFORM_INTERNAL_TOKEN=<随机内部网关 token>`。
  - RAG 隔离（当平台启用 RAG 时）：`RAG_ENABLED=true`、`QDRANT_URL`、`QDRANT_API_KEY`、`QDRANT_COLLECTION=ai_novel_u_<userId>`、`RAG_DEFAULT_TENANT=<userId>`、`EMBEDDING_PROVIDER`、`EMBEDDING_MODEL`、`EMBEDDING_VERSION`（若 Embedding 走平台内部代理则无需任何上游 Key）。未启用时 `RAG_ENABLED=false`。
- **并发拉起合并**：同一用户的并发请求共享同一个 `startingPromise`，避免重复 `fork` 竞争 `.runtime-lease.sqlite`。
- **活跃池与空闲回收**：
  - 上限 `PLATFORM_MAX_ACTIVE_WORKSPACES`（默认 `16`），空闲超时 `PLATFORM_IDLE_TIMEOUT_MS`（默认 `1800000`，即 30 分钟）。
  - 定时每 60 秒轮询超过空闲时间的子进程，通过 IPC 发送 `{ type: "idle", requestId }` 确认；达到上限时按 LRU 淘汰最久未活跃且空闲的实例；若全部实例均繁忙则返回 `503 { code: "PLATFORM_CAPACITY_BUSY" }`。
- **忙闲探测 `isWorkspaceBusy()`**：
  - 参考 [activity.ts](../../server/src/platform/deployment/demo/activity.ts)，在途 HTTP/SSE 请求 `requests > 0` 或 `pendingModelRequests > 0` 时返回 `true`。
  - 数据库检查表扩展至全功能：
    - `directorNextRunControl`（`queued`/`running`）
    - `directorRunCommand`（`queued`/`leased`/`running`）
    - `novelWorkflowTask`（`pendingManualRecovery = false` 且 `queued`/`running`）
    - `generationJob`（`pendingManualRecovery = false` 且 `queued`/`running`）
    - `novelSideEffectJob`（`pending`/`queued`/`processing`/`running`）
    - `shortStoryRevisionJob`（`queued`/`running`）
    - `ragIndexJob`（`queued`/`running`）
    - `bookAnalysis`（`queued`/`running`）
    - `manuscriptImportSession`（进行中状态）
    - `marketScanRun`（进行中状态）
    - `dramaBatchJob` / `comicBatchJob` / `styleExtractionTask` / `imageGenerationTask`（进行中状态）
  - 处于 `pendingManualRecovery = true`（例如 quality-first 人工暂停）的任务**不阻止**空闲回收；用户下次登录访问时重新拉起，手动恢复状态保持不变。
- **日志脱敏**：子进程 `stderr` 经脱敏转发器写入网关日志（清除 Bearer、`sk-*`、`apiKey`、`token`、`password`、Cookie 与完整上游 URL 路径），限制单行与总量上限。

### 6.3 内部模型代理与热更新

1. **目录接口 `GET /internal/platform/catalog`**
   - 校验子进程内部 token，返回：
     ```json
     {
       "version": 12,
       "providers": [
         {
           "provider": "deepseek",
           "displayName": "DeepSeek",
           "protocol": "openai_compatible",
           "capabilityProvider": "deepseek",
           "authMode": "bearer",
           "defaultModel": "deepseek-chat",
           "models": ["deepseek-chat", "deepseek-reasoner"],
           "hiddenModels": [],
           "reasoningEnabled": true,
           "reasoningEffort": null,
           "concurrencyLimit": 0,
           "requestIntervalMs": 0
         }
       ],
       "modelRoutes": [
         { "taskType": "writer", "provider": "deepseek", "model": "deepseek-chat", "temperature": 0.8, "maxTokens": null, "requestProtocol": "auto", "structuredResponseFormat": "auto" }
       ]
     }
     ```
   - `PlatformSecretStore`（实现 [SecretStore.ts](../../server/src/services/settings/secretStore/SecretStore.ts)）在返回 `SecretStoreRecord` 时：
     - `baseURL` 统一映射为 `${AI_NOVEL_PLATFORM_GATEWAY_URL}/internal/platform/proxy/${provider}`。
     - `key` 统一映射为 `${AI_NOVEL_PLATFORM_INTERNAL_TOKEN}`。
     - 所有写方法（`createProvider`、`updateProvider`、`upsertProvider`、`deleteProvider`）直接抛出 `403 AppError`。
2. **代理接口 `ALL /internal/platform/proxy/:provider/*`**
   - 根据内部 token 识别 `userId`（记入 `usage_logs`）。
   - 从 `platform.sqlite` 查出 `provider`（须 `isActive = 1`），解密 `encryptedApiKey`，拼接真实 `baseURL` 与子路径。
   - 剥离客户端 `Authorization` / `x-api-key` / `host` / `content-length` 等头，按供应商 `authMode` 注入真实认证头：
     - `bearer` → `Authorization: Bearer <key>`
     - `x-api-key` → `x-api-key: <key>`
     - `none` → 不注入
   - 透传 `POST` JSON 请求体与非敏感头（如 Anthropic 的 `anthropic-version`、`anthropic-beta`），完整支持 **SSE 流式响应**（透传 `Content-Type: text/event-stream`，禁止缓冲，监听客户端断开并 `abort` 上游请求）。
   - 响应结束后记录 `usage_logs`：非流式直接解析 `usage`；流式在旁路解析 SSE chunk 尾部 `usage`（缺失则记 `NULL`，不阻塞主响应流）。
   - 错误与日志中若意外出现明文上游 Key，做替换脱敏后再返回。
3. **热更新机制**
   - 管理员仅更换 API Key：网关每次代理实时读取（或内存缓存立即失效），**零重启生效**。
   - 管理员新增/编辑/禁用供应商、调整开放模型列表或默认 `model_routes`：递增 `platform_settings.catalogVersion`，向所有活跃子进程广播 IPC `{ type: "platform-catalog-updated", version }`；子进程收到后清空 `PlatformSecretStore` 缓存并调用 `loadProviderApiKeys()`。同时保留 30 秒缓存 TTL 作为兜底。

### 6.4 HTTP 路由权限矩阵（`workspaceRequestPolicy`）

挂载于 `server/src/app.ts` 中 `authMiddleware` 之后（仅 `isWorkspaceMode()` 生效）。所有写请求额外执行 `invalidTransport` 检查，拒绝结构化字段中出现 `apiKey`、`baseURL`、`endpoint`、`proxyUrl`、`proxy`、`authorization`、`headers`、`defaultHeaders`、`authMode`、`secret`、`password`、`accessToken`、`callbackToken`、`webhookUrl`。

| 路由 | 方法 | 策略 |
| --- | --- | --- |
| `/api/settings/api-keys` | `GET` | **放行并脱敏**：返回平台开放供应商，强制 `currentBaseURL: ""`、`defaultBaseURL: ""`，不含 `key` |
| `/api/settings/api-keys/:provider` | `PUT` | **403 拒绝**（`WORKSPACE_SETTING_MANAGED`） |
| `/api/settings/api-keys/balances` | `GET` | **403 拒绝**或返回空列表（防暴露供应商账户余额） |
| `/api/settings/api-keys/:provider/refresh-balance` | `POST` | **403 拒绝** |
| `/api/settings/api-keys/:provider/refresh-models` | `POST` | **403 拒绝** |
| `/api/settings/custom-providers*` | `POST` / `DELETE` | **403 拒绝** |
| `/api/settings/model-proxy` | `GET` / `PUT` | **403 拒绝**（`GET` 可返回 `{ proxyUrl: "" }`） |
| `/api/settings/model-compat/:provider` | `GET` | **放行（只读）** |
| `/api/settings/model-compat/:provider` | `PUT` | **403 拒绝** |
| `/api/settings/model-compat/:provider/probe` | `POST` | **403 拒绝**（防传入任意 `baseURL` 触发 SSRF） |
| `/api/settings/llm-selection` | `GET` | **放行**：返回用户自己的选择（若所选模型已被平台下线，回退返回平台默认模型） |
| `/api/settings/llm-selection` | `PUT` | **放行并校验**：`(provider, model)` 必须在当前平台开放且未隐藏列表内，否则 400/403 |
| `/api/settings/rag` | `GET` | **放行并脱敏**（或 403）：不暴露 `qdrantApiKey` 与真实 `qdrantUrl` |
| `/api/settings/rag` | `PUT` | **403 拒绝** |
| `/api/settings/rag/models/:provider` | `GET` | **403 拒绝** |
| `/api/settings/auto-director/channels` | `GET` / `PUT` | **403 拒绝**（首版关闭外部通知渠道） |
| `/api/auto-director/channel-callbacks/*` | 全部 | **403 拒绝**（网关层同时拦截，不转发） |
| `/api/settings/style-engine-runtime`、`/world-generation-timeout`、`/llm-history`、`/auto-director/chapter-budget`、`/auto-director/issue-policy`、`/auto-director/approval-preferences`、`/auto-director/pending-review-auto-promotion` | `GET` / `PUT` | **放行**（属于用户个人工作区偏好，存于各自 `workspace.db`） |
| `/api/llm/providers` | `GET` | **放行**：仅返回平台开放供应商与模型 |
| `/api/llm/model-routes` | `GET` | **放行**：返回平台默认路由 |
| `/api/llm/model-routes`、`/model-routes/output-limit`、`/model-routes/connectivity`、`/structured-fallback` | `PUT` / `POST` | **403 拒绝** |
| `/api/llm/test` | `POST` | **403 拒绝**（连通性测试仅限管理员在后台执行） |
| `/api/rag/connection-tests/*` | 全部 | **403 拒绝** |
| `/api/rag/reindex` | `POST` | **放行并覆盖**：强制 `req.body.tenantId = process.env.RAG_DEFAULT_TENANT` |
| 其余业务路由（小说、拆书、手稿、知识库、短剧、漫画、市场雷达、任务等） | 全部 | **放行**（在用户独立子进程与 SQLite 内执行） |

### 6.5 `runtimeCapabilities()` 扩展

在 `server/src/platform/deployment/workspace/config.ts` 中返回（保持对现有前端字段的向后兼容）：

```ts
{
  demo: false,
  platform: true,
  features: {
    rag: ragConfig.enabled,
    images: true,
    externalChannels: false,
    providerSettings: false,
    managedModels: true,
    marketRadar: true,
    manuscript: true,
    drama: true,
    comic: true,
  },
}
```

### 6.6 平台控制面 API 契约

#### 认证与状态
| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/health` | 公开 | 网关直接返回 `{ status: "ok", platform: true }`（不拉起子进程） |
| `GET` | `/api/platform/status` | 公开 | 返回 `{ platform: true, authenticated, user? }` |
| `POST` | `/api/platform/auth/login` | 公开 | 请求 `{ username, password }`，校验通过签发 Cookie，返回用户信息（含 `role`、`mustChangePassword`） |
| `POST` | `/api/platform/auth/logout` | 已登录 | 删除当前 session 并清除 Cookie |
| `GET` | `/api/platform/auth/me` | 已登录 | 返回当前用户基础信息（不含 `passwordHash`） |
| `POST` | `/api/platform/auth/change-password` | 已登录 | 请求 `{ currentPassword, newPassword }`，修改成功清除 `mustChangePassword` |

#### 管理后台（全部要求 `role === 'admin'`，否则 403）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` / `POST` | `/api/platform/admin/users` | 用户列表（附活跃状态与工作区磁盘估算）/ 创建用户（同时创建工作区记录） |
| `PATCH` / `DELETE` | `/api/platform/admin/users/:id` | 修改显示名、角色、启用/禁用（禁止禁用/删除最后一个活跃管理员）；删除用户时停进程、删目录（可选删 Qdrant Collection） |
| `POST` | `/api/platform/admin/users/:id/reset-password` | 重置密码并置 `mustChangePassword = 1`，撤销该用户旧会话 |
| `POST` | `/api/platform/admin/workspaces/:userId/stop` | 停止指定用户的工作区子进程（若正在执行任务默认返回 409，支持 `force: true`） |
| `GET` | `/api/platform/admin/providers` | 获取全部供应商配置（`hasApiKey: boolean`，不返回明文 Key） |
| `PUT` / `DELETE` | `/api/platform/admin/providers/:provider` | 新增或更新供应商（`apiKey` 留空且已存在时保留原密文；填写则重新加密覆盖）；删除供应商（若被 `model_routes` 引用则返回 409） |
| `POST` | `/api/platform/admin/providers/:provider/test` | 管理员使用平台保存的 Key 执行上游连通性测试 |
| `POST` | `/api/platform/admin/providers/:provider/fetch-models` | 管理员拉取上游可用模型列表 |
| `GET` / `PUT` | `/api/platform/admin/model-routes` | 读取/更新平台默认任务路由，校验目标 `(provider, model)` 存在且启用 |
| `GET` / `PUT` | `/api/platform/admin/settings` | 读取/更新运行参数（最大活跃实例、空闲超时等）与 RAG 提示 |
| `GET` | `/api/platform/admin/usage` | 按时间范围与用户/供应商聚合 `usage_logs`（请求数、成功/失败、token 汇总） |

### 6.7 前端适配要点

1. **登录门禁（[AccessTokenGate.tsx](../../client/src/components/layout/AccessTokenGate.tsx)）**：
   - `/api/health` 返回 `platform: true` 时，走 `/api/platform/status` 检查登录态。
   - 未登录时渲染账号密码登录表单；登录成功后初始化 `platformSession`（`userId` 命名空间），清空旧账号 Query/本地缓存，进入工作台。
   - 若 `mustChangePassword === true`，弹窗引导用户修改初始密码。
2. **导航与账号入口（`Sidebar.tsx`）**：
   - 显示当前登录用户的 `displayName`（或 `username`），提供「修改密码」与「退出登录」。
   - `role === 'admin'` 时展示「平台管理」入口，跳转到 `/platform-admin`。
3. **设置页适配（`client/src/pages/settings/`）**：
   - 当 `runtimeCapabilities.features.providerSettings === false` 时：
     - 隐藏供应商 Key 编辑、Base URL、新增/删除自定义供应商、余额查询、刷新模型列表、模型代理、外部通知渠道、RAG 连接编辑、模型探测入口。
     - 保留模型选择器（从平台开放模型列表中切换）与个人创作偏好设置。
     - 展示简洁提示（面向用户视角，如“模型服务由平台统一提供，可直接从以下列表选择当前模型”），避免使用“已迁移/不再支持”等开发过程措辞。
4. **管理后台页面（`client/src/pages/platformAdmin/`）**：
   - 遵循仓库低边框扁平视觉规范（避免重复嵌套边框卡片，用排版、间距与分隔线分组）。
   - 三个标签页：
     - **用户与工作区**：创建账号、重置密码、启用/禁用、查看在线状态与占用空间、停止运行中的工作区、删除账号（二次确认）。
     - **模型与路由**：供应商列表（内置预设 + 自定义）、配置 `baseURL` / `protocol` / `authMode` / API Key（仅提交写入，不回显明文）、拉取并勾选开放模型、设置默认模型、连通性测试、配置任务级默认路由。
     - **运行与用量**：活跃实例数 / 上限、按用户与供应商的近期调用统计。

---

## 7. 环境变量与脚本配置

### 7.1 `platform/.env.example`

```dotenv
# 网关监听
PLATFORM_HOST=127.0.0.1
PLATFORM_PORT=3200
PLATFORM_DATA_DIR=platform/.state

# 公网部署建议配置（用于同源校验与 Secure Cookie）
PLATFORM_PUBLIC_ORIGIN=
PLATFORM_COOKIE_SECURE=false

# 必填：至少 32 字符的随机主密钥，用于 AES-256-GCM 加密平台数据库中的 API Key
PLATFORM_MASTER_KEY=

# 首次启动初始化管理员（users 表非空后自动忽略）
PLATFORM_ADMIN_USERNAME=admin
PLATFORM_ADMIN_PASSWORD=

# 会话与容量控制
PLATFORM_SESSION_TTL_HOURS=168
PLATFORM_MAX_ACTIVE_WORKSPACES=16
PLATFORM_IDLE_TIMEOUT_MS=1800000

# 是否允许管理员配置内网/本机模型地址（如 Ollama / 内网网关）
PLATFORM_ALLOW_PRIVATE_UPSTREAM=true

# 可选：统一向量库配置（未部署 Qdrant 时保持 RAG_ENABLED=false）
RAG_ENABLED=false
QDRANT_URL=http://127.0.0.1:6333
QDRANT_API_KEY=
EMBEDDING_PROVIDER=openai
EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_VERSION=1
```

### 7.2 根目录 `package.json` 新增脚本

```json
{
  "build:platform": "node platform/scripts/build.cjs",
  "start:platform": "node platform/src/start.cjs",
  "dev:platform": "node platform/scripts/dev.cjs",
  "test:platform": "node --test platform/tests/*.test.cjs"
}
```

### 7.3 已有单用户数据迁移（可选运维步骤）

如需将现有单用户 `server/dev.db` 与 `server/storage/generated-images` 迁入某账号（如初始 `admin`）：
1. 停止旧服务，**先完整备份** `dev.db`（含 `-wal`/`-shm`）与 `storage/` 目录。
2. 启动一次平台网关创建目标用户，记录其 `userId`，随后停止该用户工作区（或暂停网关）。
3. 将备份的数据库文件拷贝覆盖至 `<PLATFORM_DATA_DIR>/workspaces/<userId>/data/workspace.db`（同步清理旧 `-wal`/`-shm`），将图片目录拷贝至 `workspaces/<userId>/storage/generated-images/`。
4. 建议清除该工作区 `workspace.db` 中旧 `APIKey` 表的明文 `key` 字段（`workspace` 模式不会读取它，清理可避免残留）。
5. 重新启动平台网关，用户登录后即可看到原有全部作品与附件。

---

## 8. 已知注意点与易踩坑

1. **禁止子进程读取宿主机 `.env`**：`server/src/platform/deployment/demo/environment.ts` 必须在 `isWorkspaceMode()` 时同样跳过 `dotenv/config`，并由网关设置 `DOTENV_CONFIG_PATH=<os.devNull>`。
2. **跳过旧环境变量向用户库导入**：[RagCompatibilityBootstrapService.ts](../../server/src/services/settings/RagCompatibilityBootstrapService.ts) 会把环境中的 RAG/供应商凭据写入业务库；`isWorkspaceMode()` 下须跳过。
3. **浏览器本地存储串号**：`client/src/store/chatStore.ts` 使用固定存储键保存聊天历史，必须在 `platformSession.ts` 与 `chatStore.ts` 中按 `userId` 分区或登出清理。
4. **SSRF 风险控制**：普通用户必须被禁止访问 `/api/settings/model-compat/:provider/probe`、`/api/llm/test`、`/api/rag/connection-tests/*`、`/api/settings/custom-providers*` 及任何含 `baseURL`/`endpoint` 的参数；上游地址仅限管理员配置。
5. **Prisma Client 引擎一致**：平台模式依赖 SQLite Prisma Client。同一检出目录若此前构建过 PostgreSQL 版本，须通过 `pnpm build:platform` 重新按 SQLite schema 生成并构建（与 `demo/` 约定一致）。
6. **本地文件存储路径统一**：核查所有 `writeFile` 调用均基于 `resolveDataRoot()` 或 `resolveGeneratedImagesRoot()`，并强制 `IMAGE_STORAGE_DRIVER=local`（防止多用户混用同一未分前缀的 S3/MinIO 桶）。
7. **子进程 `platform.sqlite` 零直接访问**：用户子进程**永远不直接打开** `platform.sqlite`，也不持有 `PLATFORM_MASTER_KEY`，一切元数据与上游调用均经由 loopback 内部网关。
8. **备份策略**：生产升级前应先停写并备份整个 `<PLATFORM_DATA_DIR>`（`platform.sqlite` 及全部 `workspaces/` 目录）；WAL 模式下不可仅拷贝 `.sqlite` 主文件。

---

## 9. 分阶段实施计划与验收清单

> **分支与提交策略**：从 `main` 创建功能分支 `feat/multi-user-workspace-platform`；每完成一个 Phase 并通过对应定向验证后，按仓库规范做一次提交；全部 Phase 完成后合并 `beta` 集成验收，再推进 `main`。

### Phase 1：平台控制面与工作区生命周期
- **改动范围**：
  - `platform/src/`：`config.cjs`、`crypto.cjs`、`db/store.cjs`、`db/users.cjs`、`db/workspaces.cjs`、`http/server.cjs`、`http/auth.cjs`、`http/proxy.cjs`、`workspaces/manager.cjs`、`workspaces/runtime.cjs`、`workspaces/child.cjs`、`start.cjs`。
  - `server/src/platform/deployment/workspace/`：`config.ts`、`environment.ts`、`activity.ts`、`index.ts`。
  - `server/src/runtime/appPaths.ts`、`server/src/platform/deployment/demo/environment.ts`、`server/src/app.ts`（最小接入）。
- **完成标准**：
  - 首次启动自动创建初始管理员；缺少 `PLATFORM_MASTER_KEY` 或初始密码时拒绝启动。
  - 登录/退出/改密/会话鉴权/禁用账号生效。
  - 两个用户登录并访问 `/api/novels` 时分别拉起各自子进程、生成各自 `workspace.db` 与 `storage/`，并发请求不重复 `fork`。
  - HTTP 与 SSE 代理正常；空闲超时与 LRU 回收正常；有活跃任务时不回收。
- **定向验证**：`pnpm --filter @ai-novel/server build` + Phase 1 单元/集成测试（认证、双用户隔离、空闲回收）。

### Phase 2：集中模型配置、内部代理网关与权限锁
- **改动范围**：
  - `platform/src/`：`db/models.cjs`、`http/admin.cjs`（用户 + 供应商 + 路由 + 用量接口）、`gateway/internal.cjs`、`gateway/upstream.cjs`、`gateway/ssrf.cjs`。
  - `server/src/platform/deployment/workspace/`：`catalog.ts`、`secretStore.ts`、`http.ts`。
  - `server/src/services/settings/secretStore/index.ts`、`server/src/llm/factory.ts`、`server/src/llm/modelRouter.ts`、`server/src/app.ts`、`server/src/config/rag.ts`。
- **完成标准**：
  - 管理员可在控制库增删改查供应商与任务路由，API Key 以 AES-256-GCM 密文存储且不回显。
  - 子进程通过内部代理完成 OpenAI 兼容与 Anthropic 的非流式及 SSE 流式调用，并正确写入 `usage_logs`。
  - 更换 Key 零重启生效；修改供应商/开放模型/路由后通过 IPC 刷新活跃子进程目录。
  - 普通用户可切换平台开放列表内的模型；尝试越权修改 Key/Base URL/路由/RAG 配置或传入未开放模型返回 400/403。
  - `POST /api/rag/reindex` 强制锁死 `tenantId`；Qdrant Collection 按 `ai_novel_u_<userId>` 隔离。
  - `GET /api/settings/api-keys` 不返回明文 Key 与真实 `baseURL`。
- **定向验证**：服务端 TypeScript 构建 + `node:test` 模拟上游（OpenAI/Anthropic 流式与非流式）集成测试 + 权限矩阵断言测试。

### Phase 3：前端登录、设置页精简与管理后台
- **改动范围**：
  - `client/src/lib/platformSession.ts`、`client/src/store/chatStore.ts`（换账号分区/清理）。
  - `client/src/components/layout/AccessTokenGate.tsx`、`Sidebar.tsx`。
  - `client/src/pages/settings/`（`providerSettings === false` 精简视图）。
  - `client/src/pages/platformAdmin/`（用户与工作区、模型与路由、运行与用量）及路由挂载。
- **完成标准**：
  - 平台模式下未登录进入登录页，登录后正常进入工作台；支持修改密码、退出登录与 `mustChangePassword` 提示。
  - 普通用户设置页看不到 Key/Base URL/供应商编辑与禁用项，可顺利切换开放模型并保存个人偏好。
  - 管理员可从「平台管理」完成账号全生命周期管理、供应商与 Key 配置、连通性测试、模型列表筛选、任务路由设置与用量查看。
  - 切换账号时浏览器本地缓存与 React Query 状态干净隔离。
- **定向验证**：`pnpm --filter @ai-novel/client build`（或 `pnpm typecheck`）；界面交互与视觉验收交由用户在本地实测确认。

### Phase 4：构建脚本、文档与端到端回归
- **改动范围**：
  - `platform/scripts/build.cjs`、`dev.cjs`、`platform/.env.example`、`platform/README.md`。
  - 根目录 `package.json` 新增 `*:platform` 脚本。
  - 若稳定运行契约已敲定，补充 `docs/wiki/workflows/multi-user-workspace-platform.md` 并更新 `docs/releases/release-notes.md` 与 `README.md` `## 最新更新`。
- **端到端验收清单**：
  - [ ] 从零目录执行 `pnpm build:platform && pnpm start:platform` 可正常启动并登录。
  - [ ] 用户 A 与用户 B 各自创建小说、拆书、上传/生成附件，双方数据库与文件完全隔离、互不可见。
  - [ ] 管理员禁用用户 B 后，B 的在途会话立即失效且子进程被停止。
  - [ ] 检查用户 B 的 `workspace.db`、进程环境、日志与所有 `/api/*` 响应，均不含任何真实上游 API Key 与真实 `baseURL`。
  - [ ] 用户 A 切换平台开放模型生效；管理员下线该模型或更换 Key 后无需手动重启服务。
  - [ ] 启用 Qdrant 时，A 与 B 的向量写入各自 Collection，重建与检索互不影响；关闭 Qdrant 时全站创作功能正常。
  - [ ] 活跃自动导演/拆书任务期间子进程不被空闲回收；`pendingManualRecovery` 暂停状态可回收且重启后保留暂停态。
  - [ ] 回归确认现有单用户模式与 `demo/` 测试不受影响。
