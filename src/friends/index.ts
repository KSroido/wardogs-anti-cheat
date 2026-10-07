// Worker 3：部队好友排查（`wardogs-anticheat-friends`）—— 独立于 hook / cron 的第三个 Worker。
//
// 为什么要单独拆：
//   - 这个页面每次查询要拉在线名单 + **逐个**查 Steam 好友列表（最多 friendLookupMaxMembers 次子请求），
//     耗时、子请求多；
//   - hook Worker 必须「来一条转发立刻处理、绝不能丢」，不能被这种慢查询拖累 / 抢配额；
//   - 它也不需要 cron，职责单一。
//
// 入口：`https://wardogs.ksroido.art/friends` —— 用 **Route** `wardogs.ksroido.art/friends*`
// 挂到本 Worker；比 hook Worker 的 Custom Domain（整个 host）更具体，Cloudflare 路由优先命中本 Worker。
// 见 `wrangler.friends.jsonc`。
//
// 鉴权：`ADMIN_TOKEN`；为方便浏览器直接打开，支持 `?token=<ADMIN_TOKEN>`（`Bearer` 头也行）。
//       未配置 `ADMIN_TOKEN` 时不鉴权（仅开发期）——线上建议配置。

import * as db from "../shared/db";
import type { Env } from "../shared/types";
import { json } from "../shared/util";
import { friendsPage } from "./page";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
      if (path === "/") return json({ ok: true, service: "wardogs-anticheat-friends" });

      if (path === "/friends") {
        const token = url.searchParams.get("token");
        const ok =
          !env.ADMIN_TOKEN ||
          token === env.ADMIN_TOKEN ||
          request.headers.get("Authorization") === "Bearer " + env.ADMIN_TOKEN;
        if (!ok) {
          return new Response("<h1>401 unauthorized</h1>", {
            status: 401,
            headers: { "content-type": "text/html; charset=utf-8" }
          });
        }
        return await friendsPage(env, url.searchParams.get("tag"), token);
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      const err = e as Error;
      await db.logError(env.DB, "friends", String(err.message ?? err));
      return json({ ok: false, error: String(err.message ?? err) }, 500);
    }
  }
};
