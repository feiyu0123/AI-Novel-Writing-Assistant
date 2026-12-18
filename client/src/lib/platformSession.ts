export interface PlatformUser {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  mustChangePassword: boolean;
}
export let platformUser: PlatformUser | undefined;
export async function platformRequest<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const response = await fetch("/api/platform/" + path, {
    method,
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "操作失败，请重试");
  return result.data;
}
export function enterPlatform(user: PlatformUser) {
  if (platformUser) return;
  platformUser = user;
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("X-Platform-User", user.id);
    const response = await original(input, { ...init, headers });
    if (response.status === 401 && !url.pathname.includes("/auth/")) location.reload();
    if (response.status === 409)
      void response
        .clone()
        .json()
        .then((data) => {
          if (data.code === "PLATFORM_SESSION_CHANGED") location.reload();
        })
        .catch(() => {});
    return response;
  };
  window.addEventListener("storage", (event) => {
    if (event.key === "platform:account" && event.newValue !== user.id) location.reload();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
}
export function switchAccount(id = "") {
  try {
    localStorage.setItem("platform:account", id);
  } finally {
    location.replace("/");
  }
}

export function platformKey(key: string) {
  return platformUser ? `platform:${platformUser.id}:${key}` : key;
}
