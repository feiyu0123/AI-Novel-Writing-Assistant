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
