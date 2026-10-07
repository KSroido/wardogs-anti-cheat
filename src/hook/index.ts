// Worker 入口：**只负责接收 Nightwatch 转发的击杀日志（hook）+ 后台查询接口**。
//
// ⚠️ 这里**没有** cron trigger。每分钟的定时任务（改名检测 / 进服私聊 / 自动平衡 /
// 区域检查 / 预留位赠送 / 卡车播报）已拆到独立 Worker `wardogs-anticheat-cron`
// （入口 src/cron/cron.ts，配置 wrangler.cron.jsonc）。
// 拆分的理由：转发必须「来一条立刻处理、绝不能丢」，不能被耗时的定时任务拖慢；
// 而定时任务子请求多（满人时几百次），混在一起会互相抢配额。
//
// ⚠️ 本 Worker 仍然需要 NIGHTWATCH_USERNAME/PASSWORD（判定命中后封禁/公告、
//    welcomeOnNewMatch 拉在线名单都靠它）和 STEAM_API_KEY（VAC 查询）。

import * as db from "../shared/db";
import { getBanSync, getStatus, listBans } from "../shared/rcon";
import { friendsPage } from "./friends";
import { ingest } from "./service";
import type { Env } from "../shared/types";
import { authorized, forwardAuthorized, json } from "../shared/util";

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

        /**
         * 部队好友排查页面（HTML，不是 JSON）：输入部队 tag → 列出「本队成员的好友里，
         * 当前在本局、但名字没有该 tag」的玩家（共同好友越多越可疑）。
         * 为方便浏览器直接打开，鉴权支持 `?token=<ADMIN_TOKEN>`（其它接口仍用 Bearer 头）。
         * 未配置 ADMIN_TOKEN 时不鉴权（仅开发期）——线上建议给 hook Worker 配 ADMIN_TOKEN。
         */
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

        /**
         * 诊断：核对「我们发出去的封禁到底有没有进 NW 面板的 bans 表」。
         * 面板里没有 = 只是被临时下到正在跑的服务器上，服务器一重启就失效、得手动重配。
         * 需要 FORWARD_TOKEN（游戏服 feed 用的那个密钥），别去掉鉴权：里面有 steamId。
         */
        if (path === "/diagnose") {
          if (!forwardAuthorized(request, env)) return json({ error: "unauthorized" }, 401);
          const [st, bans, ours, sync] = await Promise.all([
            getStatus(env),
            listBans(env),
            db.listExecutedBans(env.DB),
            getBanSync(env)
          ]);
          // GET /bans 的响应是 { bans: [...] }，不是裸数组（实测 2026-10-05）
          const bObj = bans.data && typeof bans.data === "object" ? (bans.data as Record<string, unknown>) : null;
          const nwRows: Record<string, unknown>[] = Array.isArray(bans.data)
            ? (bans.data as Record<string, unknown>[])
            : Array.isArray(bObj?.bans)
              ? (bObj.bans as Record<string, unknown>[])
              : [];
          const nwIds = new Set(nwRows.map((b) => String(b.steamId ?? b.steam_id ?? "")).filter(Boolean));
          // 反过来也看一眼：面板里有、但我们从没记录过的（可能是人工封的）
          const missing = ours.filter((o) => !nwIds.has(o.steamId));
          // 面板里有、但我们没发过的 = 人工封的
          const ourIds = new Set(ours.map((o) => o.steamId));
          const manual = nwRows.filter((b) => !ourIds.has(String(b.steamId ?? "")));
          const brief = (b: Record<string, unknown>) => ({
            steamId: String(b.steamId ?? ""),
            playerName: String(b.playerName ?? ""),
            reason: String(b.reason ?? ""),
            bannedAtUtc: String(b.bannedAtUtc ?? ""),
            bannedBy: String(b.bannedBy ?? ""),
            expiresAtUtc: b.expiresAtUtc ?? null,
            pendingJoin: b.pendingJoin ?? null,
            watchedHere: b.watchedHere ?? null
          });
          // ban-sync 的四个开关解析成布尔（原始响应可能是 { banWatchEnabled: ... } 或嵌套结构）
          const bs = (sync.data && typeof sync.data === "object" ? sync.data : {}) as Record<string, unknown>;
          const pickBool = (k: string) => !!bs[k];
          return json({
            nw: { ok: st.ok, status: st.status, map: (st.data as Record<string, unknown> | undefined)?.map ?? null },
            banSync: {
              ok: sync.ok,
              status: sync.status,
              banWatchEnabled: pickBool("banWatchEnabled"),
              sharedBansEnabled: pickBool("sharedBansEnabled"),
              sharedReservedSlotsEnabled: pickBool("sharedReservedSlotsEnabled"),
              sharedAutoPunishEnabled: pickBool("sharedAutoPunishEnabled"),
              raw: sync.data
            },
            nwBans: {
              ok: bans.ok,
              status: bans.status,
              error: bans.ok ? undefined : bans.data,
              count: nwRows.length,
              pendingJoinCount: nwRows.filter((b) => b.pendingJoin).length,
              all: nwRows.map(brief)
            },
            ours: { count: ours.length, newest: ours.slice(0, 5) },
            reconcile: {
              oursInNw: ours.length - missing.length,
              oursMissingFromNw: missing.length,
              missingSample: missing.slice(0, 10),
              notOurs: manual.length,
              notOursSample: manual.slice(0, 10).map(brief)
            }
          });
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
