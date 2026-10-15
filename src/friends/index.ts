// Worker 3：后台工具（`wardogs-anticheat-friends`）—— 独立于 hook / cron 的第三个 Worker。
//
// 现在挂三个页面（同一个 Worker，三条更具体的 Route，见 wrangler.friends.jsonc）：
//   - `/friends`  部队好友排查（抓窥屏/串通）—— 慢查询、子请求多，所以和 hook 分开
//   - `/dashboard` 后台面板：白名单增删改查 + 功能开关（存 D1 settings/flags）
//   - `/cash`     对局赚钱榜（每局逐人「本局入账」，读 D1 match_cash）
//
// 鉴权：
//   - `/friends` / `/cash`：`ADMIN_TOKEN`（可选）；未配则不鉴权（仅开发期）
//   - `/dashboard`：**必须**配 `ADMIN_TOKEN` 且带对 token（能改 D1，强制锁）

import * as db from "../shared/db";
import type { Env } from "../shared/types";
import { json } from "../shared/util";
import { cashApi, cashPage } from "./cash";
import { dashboardApi, dashboardPage } from "./dashboard";
import { friendsPage } from "./page";

function adminToken(request: Request, url: URL, env: Env): string | null {
  const t = url.searchParams.get("token");
  if (t) return t;
  const h = request.headers.get("Authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
}

function unauthorized(): Response {
  return new Response(
    "<!doctype html><html><body style='font:14px sans-serif;padding:24px'><h1>401 unauthorized</h1><p>此页面需要带 <code>?token=&lt;ADMIN_TOKEN&gt;</code> 访问（ADMIN_TOKEN 未配置）。</p></body></html>",
    { status: 401, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      // 后台面板 API（GET / POST，强制鉴权）
      if (path === "/dashboard/api" || path.startsWith("/dashboard/api/")) {
        if (!env.ADMIN_TOKEN || adminToken(request, url, env) !== env.ADMIN_TOKEN) return unauthorized();
        return await dashboardApi(env, request);
      }

      // 对局赚钱榜 API（只读；与 /friends 一样 ADMIN_TOKEN 可选）
      if (path === "/cash/api" || path.startsWith("/cash/api/")) {
        const token = adminToken(request, url, env);
        if (env.ADMIN_TOKEN && token !== env.ADMIN_TOKEN) return unauthorized();
        return await cashApi(env, request);
      }

      if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
      if (path === "/") return json({ ok: true, service: "wardogs-anticheat-friends" });

      // 部队好友排查（ADMIN_TOKEN 可选）
      if (path === "/friends") {
        const token = adminToken(request, url, env);
        const ok = !env.ADMIN_TOKEN || token === env.ADMIN_TOKEN;
        if (!ok) return unauthorized();
        return await friendsPage(env, url.searchParams.get("tag"), token);
      }

      // 对局赚钱榜页面（ADMIN_TOKEN 可选，同 /friends）
      if (path === "/cash") {
        const token = adminToken(request, url, env);
        const ok = !env.ADMIN_TOKEN || token === env.ADMIN_TOKEN;
        if (!ok) return unauthorized();
        return cashPage(token ?? "");
      }

      // 后台面板页面（强制鉴权）
      if (path === "/dashboard") {
        if (!env.ADMIN_TOKEN || adminToken(request, url, env) !== env.ADMIN_TOKEN) return unauthorized();
        return dashboardPage(adminToken(request, url, env) ?? "");
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      const err = e as Error;
      await db.logError(env.DB, "friends", String(err.message ?? err));
      return json({ ok: false, error: String(err.message ?? err) }, 500);
    }
  }
};
