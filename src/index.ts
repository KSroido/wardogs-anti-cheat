// Worker 入口：路由分发

import * as db from "./db";
import { runMinuteJob } from "./jobs";
import { ingest } from "./service";
import type { Env } from "./types";
import { authorized, forwardAuthorized, json } from "./util";

export default {
  // 每分钟 cron：更新 server_full flag + 满人时检测改名 + 欢迎播报
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      await runMinuteJob(env, ctx);
    } catch (e) {
      const err = e as Error;
      await db.logError(env.DB, "scheduled", String(err.message ?? err));
    }
  },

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
