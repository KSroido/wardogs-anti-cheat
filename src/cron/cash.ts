// 对局赚钱统计（match_cash）：每分钟把在线玩家的**本局入账**记下来，按「一局」聚合。
//
// 数据来源：Nightwatch `/api/servers/{id}/players` 的 `cash` 字段。
//   ⚠️ `cash` **不是**玩家存款/余额，而是**本局赚到的钱**：局内单调递增、换局归零。
//   所以「这一局某人赚了多少」= 该 `(match_id, steam_id)` 的**最大值**。
//   花销不用管（这个字段本身就是入账口径）。
//
// 为什么不直接用 NW 面板的现金图：面板那是**按阵营求和**、而且存在**浏览器 sessionStorage** 里
//   （`wdh-rcon-cash`，最多 2160 个点）—— 既不精确到人、也没有服务端历史。所以我们自己采样落 D1。
//
// 中途退出的人**不会丢**：这里是**每分钟增量 upsert**，人退服后他最后一份样本仍在库里，
//   照常参与排名（`samples` 不再增长 = 已离场，可用来标注「提前退出」）。
//
// 为什么不会额外增加 NW 请求：cron 每分钟**本来就在调** `/players`（改名检测 + 自动平衡），
//   这里只是把那一次响应里的 `cash` 多存一份。
//
// 对局 id 用 `flags.current_match`（hook 收到击杀转发时写入的 Nightwatch `matchId`），
//   这样出榜时可以直接和 `kills.match_id` 对上、按 `matchId` 筛对局。

import * as db from "../shared/db";
import type { Env, MatchCashSample, MatchCashSeriesPoint } from "../shared/types";
import { nowIso, type PlayerInfo } from "../shared/util";

/** 开关（D1 flag）：`"0"` 关闭（默认开） */
const TRACK_FLAG = "cash_track";
/** 上一次看到的「三阵营分数之和」，用于换局自检 */
const PREV_SCORE_FLAG = "cash_prev_score_total";

/**
 * 采样一轮。
 *
 * @param matchId 当前对局 id（`flags.current_match`）
 * @param map     当前地图（仅用于展示）
 * @param scoreTotal 三阵营分数之和；`null` = 这次 status 没带 `factionScores`（当作没读到，不参与自检）
 */
async function cashPollInner(
  env: Env,
  list: PlayerInfo[],
  matchId: string,
  map: string,
  scoreTotal: number | null
): Promise<void> {
  // 开关关掉 → 完全不采样、不写库（连自检也不做）
  if ((await db.getFlag(env.DB, TRACK_FLAG)) === "0") return;

  // 换局自检（**不阻塞采样**）：记分板从「有分」变「清零」= 新一局开始，
  // 正常情况 hook 会同时把 `flags.current_match` 换成新 matchId。若 matchId 没变，
  // 说明 hook 的击杀转发断了（例如 hook Worker 挂了），此时两局会被并进同一行 → 记一条错误日志备查。
  if (scoreTotal !== null) {
    const prevRaw = await db.getFlag(env.DB, PREV_SCORE_FLAG);
    const prev = prevRaw === null || prevRaw === "" ? null : Number(prevRaw);
    if (prev !== null && Number.isFinite(prev) && prev > 0 && scoreTotal === 0) {
      await db.logError(env.DB, "cash", `scoreboard wiped but current_match is still ${matchId || "(empty)"}`);
      console.log(`[cash] scoreboard wiped, current_match=${matchId || "(empty)"}`);
    }
    if (prevRaw !== String(scoreTotal)) await db.setFlag(env.DB, PREV_SCORE_FLAG, String(scoreTotal));
  }

  // 还没有对局 id（hook 从没收过击杀）→ 不采样：否则所有局会被并成同一行，数字全错
  if (!matchId) return;

  const at = nowIso();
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
  if (rows.length) await db.upsertMatchCash(env.DB, rows);

  // 同一份数据再按阵营汇总一次，存成时间序列 → `/cash` 那张「CASH THIS MATCH」图
  // （三队各自的总额 + 三队合计；算法和 NW 面板自己一样：按当前在场的人求和）。
  // 没有阵营名的（空串）不计入 —— NW 的 Total 也是「三个队相加」，不是「全服相加」。
  const byFaction = new Map<string, MatchCashSeriesPoint>();
  for (const p of list) {
    const f = (p.faction || "").trim();
    if (!f) continue;
    const cur = byFaction.get(f) ?? { faction: f, cash: 0, players: 0 };
    cur.cash += p.cash;
    cur.players += 1;
    byFaction.set(f, cur);
  }
  if (byFaction.size) await db.insertCashSeries(env.DB, matchId, at, [...byFaction.values()]);
}

/**
 * 对外入口：**把整轮采样包在 try 里**。
 *
 * ⚠️ 统计不是关键路径 —— 哪怕 D1 写失败（例如分块参数超限、D1 抖动），也绝不能把整轮 cron 拖死，
 * 后面的暖服发卡 / 卡车播报 / 饭点提醒都得照常跑（2026-10-15 就吃过一次：`upsertMatchCash`
 * 报 `too many SQL variables` 直接把那一分钟的 cron 打断）。失败只记一条 `worker_errors`
 * （`source='cash'`）备查，并留在 `wrangler tail` 里。
 */
export async function cashPoll(
  env: Env,
  list: PlayerInfo[],
  matchId: string,
  map: string,
  scoreTotal: number | null
): Promise<void> {
  try {
    await cashPollInner(env, list, matchId, map, scoreTotal);
  } catch (e) {
    console.log("[cash] poll failed:", e);
    try {
      await db.logError(env.DB, "cash", `cashPoll failed: ${e instanceof Error ? e.message : String(e)}`);
    } catch {
      // 连记日志都失败（D1 挂了）：只留在 wrangler tail 里
    }
  }
}
