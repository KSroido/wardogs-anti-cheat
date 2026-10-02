// 判定规则：函数调用列表 0..n-1，按数组顺序执行，命中扣业力。
// 阈值/扣分都在 config.ts，这里只写判断逻辑。

import { CONFIG } from "./config";
import type { Evaluation, PlayerContext, RuleHit } from "./types";

export interface Rule {
  id: string;
  label: string;
  evaluate: (ctx: PlayerContext) => { hit: boolean; amount: number; reason: string };
}

export const RULES: Rule[] = [
  {
    id: "frequent_rename",
    label: "Frequent renames (same SteamID)",
    evaluate: (c) => {
      const groups = Math.floor(c.renameCount / CONFIG.renameCountThreshold);
      return groups > 0
        ? { hit: true, amount: groups * CONFIG.renameAmount, reason: `${c.renameCount} renames in window` }
        : { hit: false, amount: 0, reason: "" };
    }
  },
  {
    id: "vac_history",
    label: "Steam VAC history",
    evaluate: (c) =>
      c.vacBanCount > 0
        ? { hit: true, amount: CONFIG.vacHistoryAmount, reason: `${c.vacBanCount} VAC ban(s) on record` }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "too_far_kill",
    label: "Too-far kill (hub-flagged)",
    evaluate: (c) =>
      c.tooFarKills > 0
        ? { hit: true, amount: CONFIG.tooFarKillAmount, reason: `${c.tooFarKills} too-far kill(s)` }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "headshot_rate_high",
    label: "Headshot rate too high",
    evaluate: (c) =>
      c.headshotPercent > CONFIG.headshotPercentThreshold && c.kills >= CONFIG.headshotMinKills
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
      c.headshotPercent > CONFIG.kdMinHeadshotPercent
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
      c.kills > CONFIG.killsHighThreshold && c.headshotPercent > CONFIG.killsMinHeadshotPercent
        ? {
            hit: true,
            amount: CONFIG.killsHighAmount,
            reason: `${c.kills} kills / HS ${c.headshotPercent.toFixed(1)}%`
          }
        : { hit: false, amount: 0, reason: "" }
  },
  {
    id: "kd_hs_combo",
    label: "疑似作弊",
    evaluate: (c) =>
      c.kills > CONFIG.kickMinKills &&
      c.killDeathRatio >= CONFIG.kickMinKd &&
      c.headshotPercent >= CONFIG.kickMinHeadshotPercent
        ? {
            hit: true,
            amount: CONFIG.kickAmount,
            reason: `kills ${c.kills} / K/D ${c.killDeathRatio.toFixed(2)} / HS ${c.headshotPercent.toFixed(1)}%`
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
      hits.push({ ruleId: rule.id, label: rule.label, amount: r.amount, reason: r.reason });
      total += r.amount;
      if (CONFIG.ruleSemantics === "short-circuit") break;
    }
  }
  return { hits, total };
}
