// Worker 入口：**只负责接收 Nightwatch 转发的击杀日志（hook）+ 后台查询接口**。
//
// ⚠️ 这里**没有** cron trigger。每分钟的定时任务（改名检测 / 进服私聊 / 自动平衡 /
// 区域检查 / 预留位赠送 / 卡车播报）已拆到独立 Worker `wardogs-anticheat-cron`
// （入口 src/cron.ts，配置 wrangler.cron.jsonc）。
// 拆分的理由：转发必须「来一条立刻处理、绝不能丢」，不能被耗时的定时任务拖慢；
// 而定时任务子请求多（满人时几百次），混在一起会互相抢配额。
//
// ⚠️ 本 Worker 已不再需要 STEAM_API_KEY / NIGHTWATCH_* （VAC 查询在转发时仍需要，
//    查不到会跳过），但保留设置也无副作用。

import * as db from "./db";
import { ingest } from "./service";
import type { Env } from "./types";
import { authorized, forwardAuthorized, json } from "./util";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      // 接收 Nightwatch 转发（POST）：任意路径都收，兼容转发可能带的子路径
      if (request.method === "POST") {
        if (!forwardAuthorized(request, env)) return json({ error: "unauthorized" }, 401);
        return await ingest(request, env, ctx);
      }

      if (request.method === "GET") {
        if (path === "/") return json({ ok: true, service: "wardogs-anti-cheat" });

        if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

        if (path === "/players") return json(await db.listPlayers(env.DB));
        if (path === "/actions") return json(await db.listActions(env.DB));
        if (path === "/karma") return json(await db.listKarmaEvents(env.DB));

        const m = path.match(/^\/players\/([^/]+)$/);
        if (m) {
          const player = await db.getPlayer(env.DB, decodeURIComponent(m[1]));
          const stats = await db.getStats(env.DB, decodeURIComponent(m[1]));
          return json({ player, stats });
        }
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      const err = e as Error;
      await db.logError(env.DB, "fetch", String(err.message ?? err));
      return json({ ok: false, error: String(err.message ?? err), stack: err.stack }, 500);
    }
  }
};
