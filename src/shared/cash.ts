// 赚钱统计的**共享写入**：cron 每分钟采一次，hook 在「本局结束」时**补采一次**。
//
// 为什么 hook 也要采：钱**不在 kill feed 里**（实测 38,993 条原始转发里，`cash`/`money`/`loot`
// 全是玩家名字，没有任何金额字段），只能靠轮询 NW `/players`。cron 每分钟一次，
// 玩家在「最后一次采样」之后赚的钱会漏掉；局末补采把「刚结束那一局的最终值」抓下来，
// 误差从「最多 1 分钟」压到「局末那几秒」。
//
// 三张表的分工见 `src/cron/cash.ts` 顶部注释（逐人 MAX / 阵营曲线 / 逐人分钟快照）。

import * as db from "./db";
import { getPlayers } from "./rcon";
import type { Env, MatchCashSample, MatchCashSeriesPoint } from "./types";
import { extractPlayerList, hasPlayersArray, nowIso, type PlayerInfo } from "./util";

/** 开关（D1 flag）：`"0"` 关闭赚钱统计（默认开） */
const TRACK_FLAG = "cash_track";
/** 局末补采的去重标记：值形如 `<matchId>:<epoch>@<at>`，同一局只补一次 */
const POST_SAMPLE_FLAG = "cash_post_sample";

/**
 * 把一份 `/players` 采样写进三张表（逐人榜 MAX / 阵营曲线 / 逐人分钟快照）。
 *
 * `at` = 采样时刻（写库时归整到整分钟）。**去重由调用方负责**：
 * cron 用 flag `cash_minute`（一分钟只采一次）、hook 的局末补采用 `cash_post_sample`（每局只补一次）。
 */
export async function writeCashSample(
  env: Env,
  matchId: string,
  epoch: number,
  list: PlayerInfo[],
  map: string,
  at: string
): Promise<void> {
  if (!matchId || !list.length) return;

  const rows: MatchCashSample[] = [];
  for (const p of list) {
    if (!p.steamId) continue;
    rows.push({
      matchId,
      steamId: p.steamId,
      name: p.name,
      faction: p.faction,
      map,
      cash: p.cash,
      at
    });
  }
  if (rows.length) await db.upsertMatchCash(env.DB, matchId, epoch, rows);

  // 同一份数据再按阵营汇总一次 → 那条「CASH THIS MATCH」曲线
  // （三队各自的总额；算法和 NW 面板自己一样：按当前在场的人求和。没有阵营名的（空串）不计入）
  const byFaction = new Map<string, MatchCashSeriesPoint>();
  for (const p of list) {
    const f = (p.faction || "").trim();
    if (!f) continue;
    const cur = byFaction.get(f) ?? { faction: f, cash: 0, players: 0 };
    cur.cash += p.cash;
    cur.players += 1;
    byFaction.set(f, cur);
  }
  if (byFaction.size) await db.insertCashSeries(env.DB, matchId, epoch, at, [...byFaction.values()]);

  // 逐人分钟快照 → 「时间段赚钱统计」（`match_cash` 只留最大值，算不出「时段初的值」）
  await db.insertCashSnapshots(
    env.DB,
    matchId,
    epoch,
    at.slice(0, 16),
    rows.map((r) => ({ steamId: r.steamId, name: r.name, faction: r.faction, cash: r.cash })),
    at
  );
}

/**
 * **本局结束时的补采**：hook 处理 `match_state PostMatch` 时调用（走 `ctx.waitUntil`，不阻塞转发）。
 *
 * - 自己拉一次 `/players`（**每局只多 1 次** NW 请求，不是每次击杀）；
 * - 同一局只补一次（`cash_post_sample` 记 `<matchId>:<epoch>@<at>`，NW 重发同一个 POST 也不会重复采）；
 * - **失败绝不影响转发/判定**：整段包 try，只记一条 `worker_errors`（`source='cash'`）。
 */
export async function cashFinalSample(env: Env, matchId: string, epoch: number): Promise<void> {
  try {
    if (!matchId) return;
    if ((await db.getFlag(env.DB, TRACK_FLAG)) === "0") return;

    const key = `${matchId}:${epoch}`;
    const seen = await db.getFlag(env.DB, POST_SAMPLE_FLAG);
    if (seen && seen.startsWith(`${key}@`)) return; // 这一局已经补采过

    const players = await getPlayers(env);
    if (!players.ok || !hasPlayersArray(players.data)) {
      await db.logError(env.DB, "cash", `post-match sample: /players unavailable (status=${players.status})`);
      return;
    }
    const list = extractPlayerList(players.data);
    // 全场都是 0 = 这一局的钱已经被清过了（换局后 1~2 分钟才归零，补采可能正好落在那一分钟）：
    // 没什么可补的，而且写下去只会在旧局曲线尾巴上加一个 0 点。跳过（不写标记 → 下次事件还会试）
    if (list.length > 0 && list.every((p) => !p.cash)) {
      console.log("[cash] post-match sample skipped: all cash are 0 (already wiped)");
      return;
    }
    const at = nowIso();
    // 地图只用于展示：取 flags.current_map（hook 换局时写进去的），省一次 /status 请求
    const map = (await db.getFlag(env.DB, "current_map")) || "";
    await writeCashSample(env, matchId, epoch, list, map, at);
    await db.setFlag(env.DB, POST_SAMPLE_FLAG, `${key}@${at}`);
    console.log(`[cash] final sample: match=${matchId} epoch=${epoch} players=${list.length} at=${at}`);
  } catch (e) {
    console.log("[cash] post-match sample failed:", e);
    try {
      await db.logError(env.DB, "cash", `post-match sample failed: ${e instanceof Error ? e.message : String(e)}`);
    } catch {
      // 连记日志都失败（D1 挂了）：只留在 wrangler tail 里
    }
  }
}
