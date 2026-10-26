// 定时任务（每分钟 cron）：更新「满人」flag + 满人时轮询玩家列表检测改名 + 进服处理（join 事件：私聊须知 + 赞助商广播）+ 定时全服播报（卡车规则）

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { getPlayers, getStatus } from "../shared/rcon";
import type { Env } from "../shared/types";
import {
  extractMapName,
  extractPlayerCount,
  extractPlayerList,
  hasPlayersArray,
  nowIso
} from "../shared/util";
import { balancePoll } from "./balance";
import { cashPoll } from "./cash";
import { joinPoll } from "./join";
import { leavePoll } from "./leave";
import { lowTrafficMode } from "./low-traffic";
import { eventNotice, mealNotice, truckNotice } from "./notice";
import { regionCheck, steamWhitelistUnban } from "./region";
import { bansharePoll } from "../shared/banshare";
import { dailyReservedSlots, refreshReservedValid, snapshotReservedSlots } from "./reserved";
import { autoReservedSlots } from "./reserved-auto";

export async function runMinuteJob(env: Env, ctx?: ExecutionContext): Promise<void> {
  // 0a) 刷新「有效预留位」（cron 拉 NW → 写 flags.reserved_valid）；本轮判定豁免要用
  await refreshReservedValid(env);

  // 0a') 预留位「每日全量快照」：每个 UTC 日抓一次整份列表（含**到期时间**）落 D1。
  //      今天存过就零请求返回；抓失败 1 小时后重试，直到当天抓到为止（详见 reserved.ts）。
  await snapshotReservedSlots(env);

  // 0b) 读 D1（settings 各白名单/名单 + flags.reserved_valid）进进程内缓存，本轮各任务同步读
  await db.refreshSettings(env.DB);

  // 0) 每次 cron 校准白名单业力：高手组应该始终 >= whitelistKarma(150)。
  //    不依赖玩家列表，即使下面拿不到玩家也要执行。
  await db.syncWhitelistKarma(env.DB);

  // 1) 服务器状态 → 更新 server_full flag（人数 > 阈值才开启检测）
  //    拿不到状态（网络抖动/非200/登录失败）时**不更新**，沿用上一轮旧值，避免把「满人」误判成「没人」。
  const status = await getStatus(env);
  let full = (await db.getFlag(env.DB, "server_full")) === "1";
  if (status.ok) {
    const count = extractPlayerCount(status.data);
    full = count >= CONFIG.serverFullThreshold;
    await db.setFlag(env.DB, "server_full", full ? "1" : "0");
  }

  // 2) 拉玩家列表（欢迎播报 + 改名检测 + 自动平衡共用）
  //    拿不到玩家列表时 list = null —— 「拿不到」≠「真的没人」，后续依赖列表的任务一律跳过，
  //    尤其不能更新暖服的「上一轮人数」游标（否则会把拿不到误判成没人，下一轮误触发发卡）。
  const players = await getPlayers(env);
  const list = players.ok && hasPlayersArray(players.data) ? extractPlayerList(players.data) : null;

  /**
   * ⏸ **总暂停开关**（D1 flag `anti_cheat_pause`，`'1'` = 暂停）：
   * 除 **联合 ban** 之外的所有自动化任务全部跳过 —— 进服私聊/欢迎、自动平衡、Steam 风险检查、
   * 白名单回溯解封、卡车/饭点/活动播报、低客流模式、预留位自动调整与发卡抽奖、对局赚钱统计……
   * 保留部分：状态与在线名单（上面已跑，`server_full` 照常更新）+ **`bansharePoll`（查联合库并踢人）**。
   *
   * 这是「暂停」不是「删除」：flag 改回 `'0'` 或删掉，下一分钟全部恢复。
   * 顶部那几件（刷新有效预留位 / 每日快照 / 读设置 / 校准白名单业力）属于轻量维护，继续跑，
   * 因为 `bansharePoll` 判豁免要用到 `flags.reserved_valid`。
   */
  if ((await db.getFlag(env.DB, "anti_cheat_pause")) === "1") {
    // 数据类任务照常跑（否则赚钱榜会断档）：对局赚钱统计（match_cash / cash_snapshots）
    if (list) {
      const matchId = (await db.getFlag(env.DB, "current_match")) || "";
      await cashPoll(env, list, matchId, status.ok ? extractMapName(status.data) : "");
    }
    if (list) await bansharePoll(env, list);
    return;
  }

  // 3) 进服处理（join 事件）：依赖 server-log 事件，list 只用于暖服提示的人数判断；
  //    拿不到 list 时按 0 人处理（暖服提示这轮不发，私聊/赞助商欢迎照常）
  await joinPoll(env, ctx, list ? list.length : 0);

  // 3.5) 自动平衡（满人才检测；已开始的计划即使掉出满人也执行完）——依赖 list，拿不到就跳过
  if (list) await balancePoll(env, ctx, full, list);

  // 3.55) Steam 账户区域限制——依赖 list，拿不到就跳过（下一轮重试）
  if (list) await regionCheck(env, list);

  // 3.56) 联合 Ban：在线玩家对照联邦库（命中 cheat 类 → 踢出）。依赖 list，同样跳过
  if (list) await bansharePoll(env, list);

  // 3.56) 白名单回溯解封（steamWhitelist 里被封过的自动解封）——不依赖 list，照常
  await steamWhitelistUnban(env);

  // 3.57) 对局赚钱统计（每局每人「本局入账」的最大值）——依赖 list，拿不到就跳过。
  //       对局 id 取 `flags.current_match`（hook 收 match_state/击杀时写的 NW matchId），
  //       这样出榜能按 matchId 筛，并和 `kills.match_id` 对得上。
  if (list) {
    const matchId = (await db.getFlag(env.DB, "current_match")) || "";
    await cashPoll(env, list, matchId, status.ok ? extractMapName(status.data) : "");
  }

  // 3.6) 暖服奖励：人数跨越阈值判定 + 更新「上一轮人数」游标——依赖 list，拿不到就跳过
  if (list) await dailyReservedSlots(env, list);

  // 3.7) 定时全服播报（卡车规则）——不依赖 list，照常
  await truckNotice(env);

  // 3.72) 活动播报（**默认关**，flag `event_notice` 只有 '1' 才开；每 `event_notice_interval` 分钟一次）—— 不依赖 list
  await eventNotice(env);

  // 3.75) 饭点提醒（北京时间 11:30 / 17:30）——不依赖 list，照常
  await mealNotice(env);

  // 3.76) 低客流模式：**时间窗（北京 23:00→09:00）或在线人数 < 阈值（默认 65）** 任一命中 →
  //       切低客流设置（四项 Steam 限制全关、只留 VAC + 关 NW 高延迟踢 + 计分间隔 30s）；条件消失自动恢复。
  //       状态对账（每秒对一次 → 只有真的变了才动手），不依赖「到点那一刻」。不依赖 list？要人数 → 传 list.length。
  await lowTrafficMode(env, list ? list.length : null);

  // 3.77) 预留位数量自动调整（`maxReservedSlots`，把人数往期望值 Y 上带）——依赖 list 拿在线人数。
  //       运行时开关 `reserved_auto`（**默认关**）；每 X 分钟才真查一次 NW 设置，其余分钟零请求。
  if (list) await autoReservedSlots(env, list);

  // 3.8) 管理员下线提醒（监测 adminLeaveWatch 的 leave 事件 → 全服播报）——不依赖 list，照常
  await leavePoll(env);

  // 3.9) 换边守卫（独立 Worker `wardogs-anticheat-switch`）——由本 cron 主动驱动。
  //      为什么不让它自己 cron：**新建** Worker 的 cron 在 CF 上不触发（实测：schedule 已注册但从不跑）；
  //      用 service binding 每分钟调一次，保证可靠。它内部有游标去重，重复调用是幂等的。
  if (env.SWITCH) {
    const trigger = env.SWITCH
      .fetch("https://switch/run", { method: "POST", headers: { "x-wardogs-internal": "1" } })
      .then(() => undefined)
      .catch((e) => db.logError(env.DB, "switch", `trigger failed: ${String((e as Error).message ?? e)}`));
    if (ctx) ctx.waitUntil(trigger);
    else await trigger;
  }

  // 4) 满人时才做改名检测（批量）——依赖 list，拿不到或非满人就跳过
  if (!full || !list) return;
  await db.syncOnlineNames(
    env.DB,
    list.map((p) => ({ steamId: p.steamId, name: p.name, faction: p.faction })),
    nowIso()
  );
}
