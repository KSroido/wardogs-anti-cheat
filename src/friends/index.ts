// Worker 3：后台工具（`wardogs-anticheat-friends`）—— 独立于 hook / cron 的第三个 Worker。
//
// 现在挂三个页面（同一个 Worker，三条更具体的 Route，见 wrangler.friends.jsonc）：
//   - `/friends`  部队好友排查（抓窥屏/串通）—— 慢查询、子请求多，所以和 hook 分开
//   - `/dashboard` 后台面板：白名单增删改查 + 功能开关（存 D1 settings/flags）
//   - `/cash`     金钱统计（时段综合 + 每局逐人榜/曲线，读 D1 match_cash / *_series / cash_snapshots）
//
// 鉴权（三层隔离）：
//   - `/dashboard` + `/dashboard/api`：**必须** `ADMIN_TOKEN`（能改 D1，强制锁死）
//   - `/friends`：`ADMIN_TOKEN` 可选（未配则开放，仅开发期用）
//   - `/cash` + `/cash/api`：**默认公开**（要给群友/合作方看榜），但留了开关 ——
//     D1 flag `cash_public='0'` 就退回「必须带 token」，不用发版。
//     注意：这正是「隔离」的做法 —— 公开的只有 /cash 这条只读路径，
//     它不碰 settings/flags，也不暴露任何写操作；token 也绝不会出现在公开页面的链接里。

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

/**
 * `/cash` 是否需要 token：默认**不需要**（公开给群友看榜）。
 * 只有 D1 flag `cash_public='0'` 时才要求带对 `ADMIN_TOKEN`。
 * flag 读失败（D1 抖动）按「公开」处理 —— 这是个只读排行榜，不是安全边界。
 */
async function cashNeedsToken(env: Env, request: Request, url: URL): Promise<boolean> {
  if (!env.ADMIN_TOKEN) return false;
  try {
    if ((await db.getFlag(env.DB, "cash_public")) !== "0") return false;
  } catch {
    return false;
  }
  return adminToken(request, url, env) !== env.ADMIN_TOKEN;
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

      // 金钱统计 API（只读，**默认公开**；`cash_public='0'` 时要求 token）
      if (path === "/cash/api" || path.startsWith("/cash/api/")) {
        if (await cashNeedsToken(env, request, url)) return unauthorized();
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

      // 金钱统计页面（**默认公开**；`cash_public='0'` 时要求 token）
      if (path === "/cash") {
        if (await cashNeedsToken(env, request, url)) return unauthorized();
        return cashPage("");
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
