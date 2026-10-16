// 对局赚钱统计（match_cash / match_cash_series / cash_snapshots）：每分钟采样一次。
//
// 数据来源：Nightwatch `/api/servers/{id}/players` 的 `cash` 字段。
//   ⚠️ `cash` **不是**玩家存款/余额，而是**本局赚到的钱**：局内单调递增、换局归零。
//   花销不用管（这个字段本身就是入账口径）。
//
// 三张表、三种用途（同一份 /players 数据，写入时多写几份）：
//   1) `match_cash`         逐人：每局取**最大值**    → 榜单「这局谁赚了多少」（中途退出也不丢）
//   2) `match_cash_series`  按阵营：每分钟一条        → NW 面板那张 CASH THIS MATCH 曲线
//   3) `cash_snapshots`     逐人：每分钟一条          → 「时间段赚钱统计」（时段末 cash − 时段初 cash，
//                                                     可跨多局加和；精确到分钟）
//
// 为什么不直接用 NW 面板的现金图：面板那是**按阵营求和**、而且存在**浏览器 sessionStorage** 里
//   （`wdh-rcon-cash`，最多 2160 个点）—— 既不精确到人、也没有服务端历史。所以我们自己采样落 D1。
//
// 中途退出的人**不会丢**：这里是**每分钟增量 upsert**，人退服后他最后一份样本仍在库里，
//   照常参与排名（`samples` 不再增长 = 已离场，可用来标注「提前退出」）。
//
// 为什么不会额外增加 NW 请求：cron 每分钟**本来就在调** `/players`（改名检测 + 自动平衡），
//   这里只是把那一次响应里的 `cash` 多存几份。
//
// 对局 id 用 `flags.current_match`（hook 收到 match_state / 击杀时写入的 NW `matchId`），
//   这样出榜时可以直接和 `kills.match_id` 对上、按 `matchId` 筛对局。
//   ⚠️ Season 2 实测同图多局共用 matchId —— 换局信号是 hook 的 match_epoch（match_state 驱动）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import type { Env, MatchCashSample, MatchCashSeriesPoint } from "../shared/types";
import { nowIso, type PlayerInfo } from "../shared/util";

/** 开关（D1 flag）：`"0"` 关闭（默认开） */
const TRACK_FLAG = "cash_track";
/** 本轮已采过的「整分钟」标记（去重：同一分钟两轮 cron 交叠/重跑时只采第一次） */
const CASH_MINUTE_FLAG = "cash_minute";
/** 上一轮采样时的 epoch：变了说明换局了，那一份样本夹着上一局的余额 → 跳过 */
const SEEN_EPOCH_FLAG = "cash_seen_epoch";

/**
 * 采样一轮。
 *
 * @param matchId 当前对局 id（`flags.current_match`）
 * @param map     当前地图（仅用于展示）
 */
async function cashPollInner(env: Env, list: PlayerInfo[], matchId: string, map: string): Promise<void> {
  // 开关关掉 → 完全不采样、不写库
  if ((await db.getFlag(env.DB, TRACK_FLAG)) === "0") return;

  // 本局的纪元号：hook 收到 feed 的 match_state PreMatch 时 +1（见 src/hook/service.ts）。
  // Season 2 同图多局共用 matchId，所以「哪一局」= (match_id, epoch)。series 采样按 epoch 分段，
  // 否则上一局尾声的高额采样会被画进新局曲线的开头（假山 bug）。
  const epoch = Number((await db.getFlag(env.DB, "match_epoch")) || "0");

  // 还没有对局 id（hook 从没收过任何对局事件）→ 不采样：否则所有局会被并成同一行，数字全错
  if (!matchId) return;

  // 换局后的**第一份样本**要丢掉：实测换局那一分钟 `/players` 里还是**上一局的钱**
  //  （epoch 7 首采：Valkyra 1.19M / Lonestar 876k / Manticore 676k；下一分钟才全 0），
  //   把它记进新局会让榜单虚高（第 7 局榜首 93,055 其实是上一局的余额）、时段统计出负数。
  //   只在「epoch 变了」时跳过一份；部署后第一次采样（flag 为空）照常采，不丢数据。
  const seenEpoch = await db.getFlag(env.DB, SEEN_EPOCH_FLAG);
  if (seenEpoch !== null && Number(seenEpoch) !== epoch) {
    await db.setFlag(env.DB, SEEN_EPOCH_FLAG, String(epoch));
    console.log(`[cash] new epoch ${epoch} -> skip the transition sample (上一局的余额还没清)`);
    return;
  }
  if (seenEpoch === null) await db.setFlag(env.DB, SEEN_EPOCH_FLAG, String(epoch));

  // 归整到整分钟：同一分钟内两轮 cron 交叠/重跑时，series 写的是同一个键（覆盖，幂等），
  // 不会像毫秒级时间戳那样产生同一分钟的多个点（锯齿 bug）。
  const at = nowIso();
  const minute = `${at.slice(0, 16)}`;
  if (minute === (await db.getFlag(env.DB, CASH_MINUTE_FLAG))) return; // 这一分钟已经采过了
  await db.setFlag(env.DB, CASH_MINUTE_FLAG, minute);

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
  if (byFaction.size) await db.insertCashSeries(env.DB, matchId, epoch, at, [...byFaction.values()]);

  // 逐人每分钟快照 → `/cash` 的「时间段赚钱统计」（时段末 cash − 时段初 cash）。
  // `match_cash` 只留了每局最大值，算不出「时段初的值」，所以必须单独存这份。
  await db.insertCashSnapshots(
    env.DB,
    matchId,
    epoch,
    minute,
    rows.map((r) => ({ steamId: r.steamId, name: r.name, faction: r.faction, cash: r.cash })),
    at
  );

  // 整点顺带清理过期快照（一天一次就够，多删无害；D1 免费额度友好）
  if (at.slice(11, 16) === "00:00") {
    await db.pruneCashSnapshots(env.DB, CONFIG.cashSnapshotRetentionDays);
  }
}

/**
 * 对外入口：**把整轮采样包在 try 里**。
 *
 * ⚠️ 统计不是关键路径 —— 哪怕 D1 写失败（例如分块参数超限、D1 抖动），也绝不能把整轮 cron 拖死，
 * 后面的暖服发卡 / 卡车播报 / 饭点提醒都得照常跑（2026-10-15 就吃过一次：`upsertMatchCash`
 * 报 `too many SQL variables` 直接把那一分钟的 cron 打断）。失败只记一条 `worker_errors`
 * （`source='cash'`）备查，并留在 `wrangler tail` 里。
 */
export async function cashPoll(env: Env, list: PlayerInfo[], matchId: string, map: string): Promise<void> {
  try {
    await cashPollInner(env, list, matchId, map);
  } catch (e) {
    console.log("[cash] poll failed:", e);
    try {
      await db.logError(env.DB, "cash", `cashPoll failed: ${e instanceof Error ? e.message : String(e)}`);
    } catch {
      // 连记日志都失败（D1 挂了）：只留在 wrangler tail 里
    }
  }
}
