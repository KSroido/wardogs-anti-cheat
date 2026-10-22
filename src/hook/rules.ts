// 判定规则：函数调用列表 0..n-1，按数组顺序执行，命中扣业力。
// 阈值/扣分都在 config.ts，这里只写判断逻辑。

import { CONFIG } from "../shared/config";
import type { Evaluation, PlayerContext, RuleHit } from "../shared/types";

export interface Rule {
  id: string;
  label: string;
  /** 可选：命中后写进「封禁理由」的文案。不填则用 `${label}: ${reason}`。用于不想暴露规则细节的规则 */
  banReason?: string;
  /** 命中后走**真封禁**（`banPlayer`），而不是「业力 ≤ 0 才踢」 */
  permanentBan?: boolean;
  evaluate: (ctx: PlayerContext) => { hit: boolean; amount: number; reason: string };
}

export const RULES: Rule[] = [
  {
    id: "frequent_rename",
    label: "Frequent renames (same SteamID)",
    // 封禁理由只写 cheat，不暴露「频繁改名」这个判定
    banReason: "cheat",
    // 命中即**真封禁**（banPlayer → NW bans 表），不走「业力 ≤ 0 才踢」
    permanentBan: true,
    evaluate: (c) =>
      c.renameCount >= CONFIG.renameCountThreshold
        ? {
            hit: true,
            amount: CONFIG.renameAmount,
            reason: `${c.renameCount} renames in ${CONFIG.renameWindowMinutes}min`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "too_far_kill",
    label: "Too-far kill (TooFar/LongShot tag)",
    evaluate: (c) =>
      c.tooFarKills > 0
        ? {
            hit: true,
            amount: CONFIG.tooFarKillAmount,
            reason: `${c.tooFarKills} too-far kill(s) tagged TooFar/LongShot`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "longshot_2x180",
    label: "Long-range kills (2+ ≥180m)",
    evaluate: (c) =>
      c.long180Kills >= CONFIG.longShot2Count
        ? {
            hit: true,
            amount: CONFIG.longShotAmount,
            reason: `${c.long180Kills} kill(s) ≥${CONFIG.longShot2DistanceM}m (AK74M/M4/GALI)`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "longshot_3x150",
    label: "Long-range kills (3+ ≥150m)",
    evaluate: (c) =>
      c.long150Kills >= CONFIG.longShot3Count
        ? {
            hit: true,
            amount: CONFIG.longShotAmount,
            reason: `${c.long150Kills} kill(s) ≥${CONFIG.longShot3DistanceM}m (AK74M/M4/GALI)`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "kd_hs_severe",
    label: "Suspected cheat (severe)",
    evaluate: (c) =>
      c.kills > CONFIG.severeMinKills &&
      c.killDeathRatio >= CONFIG.severeMinKd &&
      c.headshotPercent >= CONFIG.severeMinHeadshotPercent
        ? {
            hit: true,
            amount: CONFIG.severeAmount,
            reason: `kills ${c.kills} / K/D ${c.killDeathRatio.toFixed(2)} / HS ${c.headshotPercent.toFixed(1)}%`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "kd_hs_suspect",
    label: "Suspected cheat (mild)",
    evaluate: (c) =>
      c.kills > CONFIG.suspectMinKills &&
      c.killDeathRatio > CONFIG.suspectMinKd &&
      c.headshotPercent > CONFIG.suspectMinHeadshotPercent
        ? {
            hit: true,
            amount: CONFIG.suspectAmount,
            reason: `kills ${c.kills} / K/D ${c.killDeathRatio.toFixed(2)} / HS ${c.headshotPercent.toFixed(1)}%`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "kd_hs_extreme",
    label: "Extreme K/D + headshot combo",
    evaluate: (c) =>
      c.kills >= CONFIG.extremeMinKills &&
      c.killDeathRatio >= CONFIG.extremeMinKd &&
      c.headshotPercent >= CONFIG.extremeMinHeadshotPercent
        ? {
            hit: true,
            amount: CONFIG.extremeAmount,
            reason: `kills ${c.kills} / K/D ${c.killDeathRatio.toFixed(2)} / HS ${c.headshotPercent.toFixed(1)}%`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "headshot_rate_high",
    label: "Headshot rate too high",
    evaluate: (c) =>
      c.headshotPercent > CONFIG.headshotPercentThreshold && c.kills > CONFIG.headshotMinKills
        ? {
            hit: true,
            amount: CONFIG.headshotAmount,
            reason: `headshot ${c.headshotPercent.toFixed(1)}% over ${c.kills} kills`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "kd_high",
    label: "K/D too high (infantry only)",
    evaluate: (c) =>
      c.kills >= CONFIG.kdMinKills &&
      c.killDeathRatio > CONFIG.kdThreshold &&
      c.headshotPercent >= CONFIG.kdMinHeadshotPercent
        ? {
            hit: true,
            amount: CONFIG.kdAmount,
            reason: `K/D ${c.killDeathRatio.toFixed(2)} / HS ${c.headshotPercent.toFixed(1)}% over ${c.kills} kills`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "kills_high",
    label: "Too many kills (infantry only)",
    evaluate: (c) =>
      c.kills > CONFIG.killsHighThreshold &&
      c.headshotPercent > CONFIG.killsMinHeadshotPercent &&
      c.killDeathRatio >= CONFIG.killsMinKd
        ? {
            hit: true,
            amount: CONFIG.killsHighAmount,
            reason: `${c.kills} kills / K/D ${c.killDeathRatio.toFixed(2)} / HS ${c.headshotPercent.toFixed(1)}%`
          }
        : { hit: false, amount: 0, reason: "" }
  }
];

export function evaluateRules(ctx: PlayerContext): Evaluation {
  const hits: RuleHit[] = [];
  let total = 0;
  for (const rule of RULES) {
    const r = rule.evaluate(ctx);
    if (r.hit) {
      hits.push({ ruleId: rule.id, label: rule.label, amount: r.amount, reason: r.reason, banReason: rule.banReason, permanentBan: rule.permanentBan });
      total += r.amount;
      if (CONFIG.ruleSemantics === "short-circuit") break;
    }
  }
  return { hits, total };
}