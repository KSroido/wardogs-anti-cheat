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
import { getBanSync, getBreakerState, getStatus, listBans } from "../shared/rcon";
import { ingest } from "./service";
import type { Env } from "../shared/types";
import { authorized, forwardAuthorized, json, guardStopped } from "../shared/util";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      // 用量守卫刹车：超额后不再收转发、不再响应查询（GET / 健康检查保留）
      const stopped = await guardStopped(env);
      if (stopped && !(request.method === "GET" && path === "/")) {
        return json({ error: "service_halted", detail: stopped }, 503);
      }

      // 接收 Nightwatch 转发（POST）：任意路径都收，兼容转发可能带的子路径
      if (request.method === "POST") {
        if (!forwardAuthorized(request, env)) {
          // 诊断：转发被拒（token 不匹配）时记一条，只记 Authorization 前缀 + 长度（不记全量）
          // 节流 5 分钟一条，避免被扫端口刷爆 worker_errors
          try {
            const lastAt = Number((await db.getFlag(env.DB, "forward_deny_log_at")) || "0");
            const h = request.headers.get("Authorization") || "";
            // 只记「看起来像真转发」的请求（带 Bearer 且长度合理）—— 公网扫描器天天 POST 到 /，
            // 那种一律 401 但不值得进 worker_errors
            if (h.length >= 20 && (!Number.isFinite(lastAt) || Date.now() - lastAt > 5 * 60_000)) {
              const prefix = h.slice(0, 12).replace(/[^\x20-\x7e]/g, "?");
              await db.logError(
                env.DB,
                "hook",
                `forward rejected: auth=${JSON.stringify(prefix)} len=${h.length} path=${url.pathname} ua=${JSON.stringify((request.headers.get("User-Agent") || "").slice(0, 40))}`
              );
              await db.setFlag(env.DB, "forward_deny_log_at", String(Date.now()));
            }
          } catch {
            /* 记日志失败不影响 401 返回 */
          }
          return json({ error: "unauthorized" }, 401);
        }
        return await ingest(request, env, ctx);
      }

      if (request.method === "GET") {
        if (path === "/") return json({ ok: true, service: "wardogs-anti-cheat" });

        /**
         * /diagnose 用的是 FORWARD_TOKEN（feed 那把），不能先过下面 authorized()（ADMIN_TOKEN）那道闸：
         * 同一个 Authorization 头不可能同时等于两个 token → 先过 ADMIN 闸会永远 401（实测 2026-11-03）。
         * /diagnose 自己在下方有 forwardAuthorized 校验，这里放行让它走到那。
         */
        if (path !== "/diagnose" && !authorized(request, env)) return json({ error: "unauthorized" }, 401);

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
          const [st, bans, ours, sync, breaker] = await Promise.all([
            getStatus(env),
            listBans(env),
            db.listExecutedBans(env.DB),
            getBanSync(env),
            getBreakerState(env)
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
            nwBreaker: breaker,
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
