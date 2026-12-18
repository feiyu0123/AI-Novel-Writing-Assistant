import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { platformRequest, platformUser, type PlatformUser } from "@/lib/platformSession";

interface Provider {
  provider: string;
  displayName: string;
  protocol: string;
  baseURL: string;
  authMode: string;
  models: string[];
  hiddenModels: string[];
  defaultModel: string;
  isActive: boolean;
  hasApiKey: boolean;
}
interface Route {
  taskType: string;
  provider: string;
  model: string;
}
interface Runtime {
  maxActiveWorkspaces: number;
  idleTimeoutMs: number;
  ragEnabled: boolean;
}
interface Usage {
  userId: string;
  provider: string;
  requests: number;
  failures: number;
  totalTokens: number;
}
const tasks = {
  planner: "规划",
  writer: "写作",
  review: "审稿",
  light_review: "轻量审稿",
  critical_review: "重点审稿",
  repair: "修订",
  replan: "重新规划",
  state_resolution: "状态整理",
  summary: "摘要",
  fact_extraction: "事实提取",
  chat: "对话",
};
const tabs = ["账号与工作区", "模型与路由", "运行与用量"];
const selectStyle = "block h-10 w-full rounded-md border bg-background px-3";
const panel = "space-y-4 rounded-xl border bg-card p-5";
const fields = "grid gap-4 sm:grid-cols-2";
const split = (value: FormDataEntryValue | null) =>
  String(value || "")
    .split(/[,，\n]/)
    .map((m) => m.trim())
    .filter(Boolean);
function form(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  return new FormData(event.currentTarget);
}
async function load() {
  const [users, providers, routes, settings, usage] = await Promise.all([
    platformRequest<(PlatformUser & { active: boolean; bytes: number })[]>("admin/users"),
    platformRequest<Provider[]>("admin/providers"),
    platformRequest<Route[]>("admin/model-routes"),
    platformRequest<Runtime>("admin/settings"),
    platformRequest<Usage[]>("admin/usage"),
  ]);
  return { users, providers, routes, settings, usage };
}
export default function PlatformAdmin() {
  const [tab, setTab] = useState(0);
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState("");
  const [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState<string[]>([]);
  const query = useQuery({
    queryKey: ["platform-admin", platformUser?.id],
    queryFn: load,
    refetchOnWindowFocus: false,
  });
  async function run(path: string, method: string, data?: unknown) {
    setBusy(true);
    setMessage("");
    try {
      const result = await platformRequest<string[]>("admin/" + path, method, data);
      if (path.endsWith("/fetch-models")) {
        setAvailable(result);
        setMessage("请选择要开放的模型，再保存。");
      } else if (path.endsWith("/test")) setMessage("模型连接成功。");
      else {
        await query.refetch();
        setMessage("操作成功。");
      }
      return true;
    } catch (error) {
      setMessage((error as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  if (!query.data) return <p className="p-6">{query.error?.message || "正在读取平台设置…"}</p>;
  const { users, providers, routes, settings, usage } = query.data;
  const current = providers.find((p) => p.provider === editing);
  const choices = providers
    .filter((p) => p.isActive)
    .flatMap((p) =>
      p.models.filter((m) => !p.hiddenModels.includes(m)).map((model) => ({ provider: p.provider, model })),
    );
  return (
    <main className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-5 p-5 text-sm">
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">平台管理</h1>
          <a href="/settings" className="underline">
            我的账号
          </a>
        </div>
        <nav className="flex flex-wrap gap-2">
          {tabs.map((label, i) => (
            <Button
              key={label}
              variant={tab === i ? "default" : "outline"}
              onClick={() => {
                setTab(i);
                setMessage("");
              }}
            >
              {label}
            </Button>
          ))}
        </nav>
        {message && (
          <p role="status" className="sticky top-0 z-10 rounded-lg border bg-background p-3">
            {message}
          </p>
        )}
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          {tab === 0 && (
            <>
              <form
                className={panel}
                onSubmit={async (e) => {
                  const node = e.currentTarget;
                  const data = form(e);
                  if (await run("users", "POST", Object.fromEntries(data))) node.reset();
                }}
              >
                <h2 className="text-lg font-medium">创建账号</h2>
                <div className={fields}>
                  <label>
                    登录名
                    <Input name="username" required />
                  </label>
                  <label>
                    显示名
                    <Input name="displayName" />
                  </label>
                  <label>
                    临时密码
                    <Input type="password" name="password" minLength={8} required autoComplete="new-password" />
                  </label>
                  <label>
                    权限
                    <select className={selectStyle} name="role">
                      <option value="user">作者</option>
                      <option value="admin">管理员</option>
                    </select>
                  </label>
                </div>
                <Button>创建独立工作区</Button>
                <p className="text-muted-foreground">首次登录时需要更改临时密码。</p>
              </form>
              {users.map((u) => (
                <section className={panel} key={u.id}>
                  <h2 className="font-semibold">
                    {u.displayName} · {u.username} · {u.role === "admin" ? "管理员" : "作者"}
                  </h2>
                  <p>
                    {u.status === "disabled" ? "已禁用" : u.active ? "运行中" : "未启动"} · 数据库约{" "}
                    {(u.bytes / 1048576).toFixed(1)} MB
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {u.active && (
                      <Button variant="outline" onClick={() => void run(`workspaces/${u.id}/stop`, "POST", {})}>
                        停止空闲工作区
                      </Button>
                    )}
                    {u.id !== platformUser?.id && (
                      <>
                        <Button
                          variant="outline"
                          onClick={() => {
                            if (confirm("更改权限会退出该账号，是否继续？"))
                              void run(`users/${u.id}`, "PATCH", { role: u.role === "admin" ? "user" : "admin" });
                          }}
                        >
                          {u.role === "admin" ? "改为作者" : "设为管理员"}
                        </Button>
                        <Button
                          variant="outline"
                          onClick={() => {
                            if (
                              u.status === "disabled" ||
                              confirm("禁用将停止正在运行的任务并退出该账号，是否继续？")
                            )
                              void run(`users/${u.id}`, "PATCH", {
                                status: u.status === "disabled" ? "active" : "disabled",
                              });
                          }}
                        >
                          {u.status === "active" ? "禁用" : "启用"}
                        </Button>
                        <Button
                          variant="outline"
                          onClick={() => {
                            if (confirm(`删除 ${u.username} 的账号和用量记录？作品文件将归档，无法从此页面恢复。`))
                              void run(`users/${u.id}`, "DELETE");
                          }}
                        >
                          删除账号
                        </Button>
                      </>
                    )}
                  </div>
                  {u.id !== platformUser?.id && (
                    <details>
                      <summary className="cursor-pointer">重置密码</summary>
                      <form
                        className="mt-3 flex gap-2"
                        onSubmit={async (e) => {
                          const node = e.currentTarget;
                          const data = form(e);
                          if (
                            confirm("重置将退出该账号并停止工作区，是否继续？") &&
                            (await run(`users/${u.id}/reset-password`, "POST", Object.fromEntries(data)))
                          )
                            node.reset();
                        }}
                      >
                        <Input
                          name="password"
                          type="password"
                          autoComplete="new-password"
                          required
                          minLength={8}
                          placeholder="至少 8 个字符的临时密码"
                        />
                        <Button>重置</Button>
                      </form>
                    </details>
                  )}
                </section>
              ))}
            </>
          )}
          {tab === 1 && (
            <>
              <section className={panel}>
                <label>
                  模型厂商
                  <select
                    className={selectStyle}
                    value={editing}
                    onChange={(e) => {
                      setEditing(e.target.value);
                      setAvailable([]);
                    }}
                  >
                    <option value="">添加厂商</option>
                    {providers.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.displayName}
                        {p.isActive ? "" : "（停用）"}
                      </option>
                    ))}
                  </select>
                </label>
                <form
                  key={editing}
                  className="space-y-4"
                  onSubmit={async (e) => {
                    const node = e.currentTarget;
                    const data = form(e);
                    const provider = String(data.get("provider"));
                    const models = Array.from(
                      new Set([...split(data.get("models")), ...data.getAll("chosen").map(String)]),
                    );
                    if (
                      await run("providers/" + provider, "PUT", {
                        ...current,
                        ...Object.fromEntries(data),
                        models,
                        hiddenModels: split(data.get("hiddenModels")),
                        isActive: data.has("isActive"),
                      })
                    ) {
                      setEditing(provider);
                      setAvailable([]);
                      (node.elements.namedItem("apiKey") as HTMLInputElement).value = "";
                    }
                  }}
                >
                  <div className={fields}>
                    <label>
                      厂商标识
                      <Input
                        name="provider"
                        required
                        pattern="[a-z][a-z0-9_\-]*"
                        placeholder="openai"
                        readOnly={!!current}
                        defaultValue={editing}
                      />
                    </label>
                    <label>
                      显示名称
                      <Input name="displayName" defaultValue={current?.displayName} />
                    </label>
                    <label>
                      协议
                      <select name="protocol" className={selectStyle} defaultValue={current?.protocol}>
                        <option value="openai_compatible">OpenAI 兼容</option>
                        <option value="anthropic">Anthropic</option>
                      </select>
                    </label>
                    <label>
                      认证方式
                      <select name="authMode" className={selectStyle} defaultValue={current?.authMode}>
                        <option>bearer</option>
                        <option>x-api-key</option>
                        <option value="none">无需密钥</option>
                      </select>
                    </label>
                    <label>
                      接口地址（含版本路径）
                      <Input
                        type="url"
                        name="baseURL"
                        required
                        defaultValue={current?.baseURL}
                        placeholder="https://example.com/v1"
                      />
                    </label>
                    <label>
                      API 密钥
                      <Input
                        type="password"
                        name="apiKey"
                        autoComplete="new-password"
                        placeholder={current?.hasApiKey ? "留空保留原密钥" : ""}
                      />
                    </label>
                    <label>
                      模型列表（逗号分隔）
                      <Input name="models" defaultValue={current?.models.join(",")} />
                    </label>
                    <label>
                      默认模型
                      <Input required name="defaultModel" defaultValue={current?.defaultModel} />
                    </label>
                    <label>
                      隐藏模型（逗号分隔）
                      <Input name="hiddenModels" defaultValue={current?.hiddenModels.join(",")} />
                    </label>
                    <label className="flex items-center gap-2">
                      <input name="isActive" type="checkbox" defaultChecked={current?.isActive ?? true} />
                      启用厂商
                    </label>
                  </div>
                  {available.length > 0 && (
                    <div className="flex max-h-60 flex-wrap gap-3 overflow-auto">
                      {available.map((m) => (
                        <label key={m}>
                          <input type="checkbox" name="chosen" value={m} /> {m}
                        </label>
                      ))}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button>保存厂商</Button>
                    {current && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => void run(`providers/${editing}/test`, "POST")}
                        >
                          测试已保存的连接
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => void run(`providers/${editing}/fetch-models`, "POST")}
                        >
                          获取模型列表
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={async () => {
                            if (confirm("删除该厂商及其密钥？") && (await run("providers/" + editing, "DELETE")))
                              setEditing("");
                          }}
                        >
                          删除厂商
                        </Button>
                      </>
                    )}
                  </div>
                </form>
              </section>
              <form
                className={panel}
                key={query.dataUpdatedAt}
                onSubmit={(e) => {
                  const data = form(e);
                  void run(
                    "model-routes",
                    "PUT",
                    Object.keys(tasks).flatMap((taskType) => {
                      const choice = choices[Number(data.get(taskType))];
                      return choice
                        ? [{ ...routes.find((r) => r.taskType === taskType), taskType, ...choice }]
                        : [];
                    }),
                  );
                }}
              >
                <h2 className="text-lg font-medium">任务默认模型</h2>
                <div className={fields}>
                  {Object.entries(tasks).map(([task, label]) => {
                    const route = routes.find((r) => r.taskType === task);
                    return (
                      <label key={task}>
                        {label}
                        <select
                          className={selectStyle}
                          name={task}
                          defaultValue={choices.findIndex(
                            (c) => c.provider === route?.provider && c.model === route?.model,
                          )}
                        >
                          <option value={-1}>跟随平台默认模型</option>
                          {choices.map((c, i) => (
                            <option key={i} value={i}>
                              {c.provider} · {c.model}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })}
                </div>
                <Button>保存任务路由</Button>
              </form>
            </>
          )}
          {tab === 2 && (
            <>
              <form
                className={panel}
                onSubmit={(e) => {
                  const data = form(e);
                  void run("settings", "PUT", {
                    maxActiveWorkspaces: Number(data.get("capacity")),
                    idleTimeoutMs: Number(data.get("seconds")) * 1000,
                  });
                }}
              >
                <div className={fields}>
                  <label>
                    同时运行的工作区上限
                    <Input
                      type="number"
                      name="capacity"
                      min={1}
                      max={128}
                      defaultValue={settings.maxActiveWorkspaces}
                      required
                    />
                  </label>
                  <label>
                    空闲回收时间（秒）
                    <Input
                      type="number"
                      min={1}
                      name="seconds"
                      defaultValue={settings.idleTimeoutMs / 1000}
                      required
                    />
                  </label>
                </div>
                <p>向量检索：{settings.ragEnabled ? "已启用" : "未启用"}，由部署环境控制。</p>
                <Button>保存运行设置</Button>
              </form>
              <section className={panel}>
                <h2 className="text-lg font-medium">累计模型用量</h2>
                {!usage.length && <p>暂无请求记录。</p>}
                {usage.map((row) => (
                  <p key={row.userId + row.provider}>
                    {users.find((u) => u.id === row.userId)?.username} · {row.provider}：{row.requests}{" "}
                    次请求，失败 {row.failures} 次，厂商报告 {row.totalTokens} tokens
                  </p>
                ))}
              </section>
            </>
          )}
        </fieldset>
      </div>
    </main>
  );
}
