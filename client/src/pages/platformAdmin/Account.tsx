import { ThemeProvider } from "@/components/theme/ThemeProvider";
import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsShell } from "@/pages/settings/components/SettingsShell";
import {
  enterPlatform,
  platformRequest,
  platformUser,
  switchAccount,
  type PlatformUser,
} from "@/lib/platformSession";

function Credentials({ change = false }: { change?: boolean }) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const query = useQueryClient();
  return (
    <form
      className="mx-auto w-full max-w-sm space-y-5 rounded-xl border bg-card p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const input = Object.fromEntries(new FormData(e.currentTarget));
        try {
          const user = await platformRequest<PlatformUser>(
            "auth/" + (change ? "change-password" : "login"),
            "POST",
            input,
          );
          query.clear();
          switchAccount(user?.id ?? platformUser?.id);
        } catch (error) {
          setMessage((error as Error).message);
          setBusy(false);
        }
      }}
    >
      <h1 className="text-xl font-semibold">{change ? "修改密码" : "登录创作工作区"}</h1>
      {change ? (
        <p className="text-sm text-muted-foreground">请设置至少 8 个字符的新密码，修改后其他设备需要重新登录。</p>
      ) : (
        <label className="block">
          账号
          <Input required name="username" autoComplete="username" />
        </label>
      )}
      <label className="block">
        {change ? "当前密码" : "密码"}
        <Input
          type="password"
          required
          name={change ? "currentPassword" : "password"}
          autoComplete="current-password"
        />
      </label>
      {change && (
        <label className="block">
          新密码
          <Input required minLength={8} type="password" name="newPassword" autoComplete="new-password" />
        </label>
      )}
      {message && (
        <p role="alert" className="text-sm text-destructive">
          {message}
        </p>
      )}
      <Button disabled={busy} className="w-full">
        {change ? "保存密码" : "登录"}
      </Button>
      {change && (
        <Button type="button" variant="outline" className="w-full" onClick={() => void logout()}>
          退出登录
        </Button>
      )}
    </form>
  );
}
async function logout() {
  await platformRequest("auth/logout", "POST");
  switchAccount();
}
export function PlatformGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<"loading" | "error" | "login" | "change" | "ready">("loading");
  useEffect(() => {
    let active = true;
    void platformRequest<{ user?: PlatformUser }>("status")
      .then(({ user }) => {
        if (!active) return;
        if (user) enterPlatform(user);
        setState(!user ? "login" : user.mustChangePassword ? "change" : "ready");
      })
      .catch(() => {
        if (active) setState("error");
      });
    return () => {
      active = false;
    };
  }, []);
  if (state === "ready") return <ThemeProvider>{children}</ThemeProvider>;
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-5">
      {state === "loading" ? (
        "正在连接工作区…"
      ) : state === "error" ? (
        <Button onClick={() => location.reload()}>连接失败，重试</Button>
      ) : (
        <Credentials change={state === "change"} />
      )}
    </main>
  );
}
export function AccountPage() {
  return (
    <SettingsShell
      title={platformUser?.displayName || "我的账号"}
      description="模型由管理员统一配置。你可以在顶部选择创作模型，选择只对自己的工作区生效。"
    >
      <Credentials change />
    </SettingsShell>
  );
}
