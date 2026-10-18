// 预留位数量自动调整（`maxReservedSlots`）
//
// 目的：把服务器人数往「期望人数 Y」上带。
// 预留位上限 R（`maxReservedSlots`）相当于**给 VIP 留出来的容量**：R 越大，普通玩家可用的位置越少；
// R 越小，普通玩家越容易挤进来。所以：
//
//   每 X 分钟看一次（在线人数 A、预留位上限 R、期望人数 Y =
//   `settings.reserved_auto_target`，默认 90）：
//   1) `A + R < Y` → 还没到期望人数，**不动**（`A + R == Y` 也要动 —— 2026-10-19 改）；
//   2) `A + R >  Y` 时：
//        - `A <  Y` → **减少** R，减 `Y - A`（放开容量，让人进得来）
//        - `A >= Y` → **增加** R，加 `A - Y`（收紧容量，压一压人数）
//   3) 算出来的新值如果**超出 [下限, 上限]**（默认 12 ~ 35）→ **整体不动**（不是夹到边界！）
//
// ⚠️ 判断用的是**期望人数 Y**，不是服务器上限 `C=maxPlayers`（2026-10-18 改）：
// 旧写法 `A + R <= C` 要等到「在线 + 预留位」顶满 100 才动手，等于总比期望人数晚一步；
// 现在只要越过 Y 就开始往 Y 上带。`maxPlayers` 只剩日志/快照用途。
//
// X / Y / 下限 / 上限 都存 D1 `settings`（面板「文案」区可改，见 dashboard 的 TEXT_META），
// 留空用 `config.ts` 默认值。运行时开关：D1 flag `reserved_auto`（**默认关**，只有显式 `'1'` 才开）。
//
// ⚠️ 写设置必须「**读全量 → 改一个字段 → PUT 回去**」（NW 面板自己的写法）：
// 只 PUT 要改的字段会把 serverName 之类清掉（见 rcon.ts 的 `setGameSettings` 注释）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { getGameSettings, setGameSettings } from "../shared/rcon";
import type { Env } from "../shared/types";
import { nowIso } from "../shared/util";

/** 运行时开关：只有显式 `'1'` 才开（默认关，因为会自动改服务器配置） */
const AUTO_FLAG = "reserved_auto";
/** 上次**成功**调整的时间戳（毫秒）；用来做「每 X 分钟一次」节流 */
const LAST_AT_KEY = "reserved_auto_at";
/** 上次结果快照（JSON，面板上展示「上次调整」用） */
const LAST_RESULT_KEY = "reserved_auto_last";
/** `maxReservedSlots` 在 NW 侧允许的绝对范围（面板里就是 0~128） */
const NW_MIN_SLOTS = 0;
const NW_MAX_SLOTS = 128;

/** 读面板上的数字设置（存 `settings` 的纯文本），非法/留空 → 用 config 兜底；再夹到 [min,max] */
async function numSetting(env: Env, key: string, fallback: number, min: number, max: number): Promise<number> {
  const raw = (await db.getSetting(env.DB, key)) ?? "";
  const n = Number(raw.trim());
  const v = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/**
 * 每分钟被 cron 调一次（`online` = 本轮在线人数）。
 * 真正干活由「距上次成功调整满 X 分钟」控制，所以大部分分钟是**零 NW 请求**直接返回。
 */
export async function autoReservedSlots(env: Env, online: number): Promise<void> {
  if (!CONFIG.reservedAutoEnabled) return; // 编译期总开关
  if ((await db.getFlag(env.DB, AUTO_FLAG)) !== "1") return; // 运行时开关（默认关）

  const intervalMinutes = await numSetting(
    env,
    "reserved_auto_minutes",
    CONFIG.reservedAutoIntervalMinutes,
    1,
    1440
  );
  const target = await numSetting(env, "reserved_auto_target", CONFIG.reservedAutoTargetPlayers, 1, 1000);
  // 预留位数量的上下限（面板可配）：算出来越界就**整体不动**，不是夹到边界
  const minSlots = Math.min(
    NW_MAX_SLOTS,
    Math.max(NW_MIN_SLOTS, await numSetting(env, "reserved_auto_min", CONFIG.reservedAutoMinSlots, NW_MIN_SLOTS, NW_MAX_SLOTS))
  );
  const maxSlots = Math.max(
    minSlots,
    Math.min(NW_MAX_SLOTS, await numSetting(env, "reserved_auto_max", CONFIG.reservedAutoMaxSlots, NW_MIN_SLOTS, NW_MAX_SLOTS))
  );

  const lastAtRaw = await db.getFlag(env.DB, LAST_AT_KEY);
  const lastAt = Number(lastAtRaw || "0");
  if (Number.isFinite(lastAt) && lastAt > 0 && Date.now() - lastAt < intervalMinutes * 60_000) return;

  const res = await getGameSettings(env);
  if (!res.ok) {
    await db.logError(env.DB, "reserved-auto", `get settings failed: ${res.status}`);
    return; // 不写时间戳 → 下一分钟重试
  }
  const st = (res.data ?? {}) as Record<string, unknown>;
  const maxPlayers = Number(st.maxPlayers) || CONFIG.reservedAutoServerCapFallback;
  const current = Number(st.maxReservedSlots);
  if (!Number.isFinite(current)) {
    await db.logError(env.DB, "reserved-auto", `maxReservedSlots not a number: ${JSON.stringify(st.maxReservedSlots)}`);
    return;
  }

  // 本轮不动的两种“正常”情况：没到期望人数 / 差值算出来是 0
  const quiet = async (reason: string) => {
    await db.setFlag(env.DB, LAST_AT_KEY, String(Date.now())); // 记时间戳，免得每分钟重复查设置
    console.log(
      `[reserved-auto] skip (${reason}): online=${online} reserved=${current} sum=${online + current} ` +
        `target=${target} cap=${maxPlayers}`
    );
  };

  const writeBack = async (next: number, extra: Record<string, unknown>) => {
    const put = await setGameSettings(env, { ...st, maxReservedSlots: next });
    if (!put.ok) {
      await db.logError(env.DB, "reserved-auto", `set maxReservedSlots=${next} failed: ${put.status}`);
      return false; // 失败不写时间戳 → 下一分钟重试
    }
    await db.setFlag(env.DB, LAST_AT_KEY, String(Date.now()));
    await db.setFlag(
      env.DB,
      LAST_RESULT_KEY,
      JSON.stringify({ at: nowIso(), online, maxPlayers, from: current, to: next, target, ...extra })
    );
    return true;
  };

  // 0) 自愈：当前值已经在 [下限, 上限] 之外（例如老版本夹到 0~128 时被推高过）→ 先拉回最近的边界。
  //    否则「越界不动」会把它永久卡死（比如停在 47，之后任何 +小增量都 > 35 → 永远不动）。
  if (current < minSlots || current > maxSlots) {
    const fixed = Math.min(maxSlots, Math.max(minSlots, current));
    if (await writeBack(fixed, { corrected: `从 ${current} 拉回区间 [${minSlots}, ${maxSlots}]` })) {
      console.log(`[reserved-auto] corrected: ${current} -> ${fixed}（拉回 [${minSlots}, ${maxSlots}]）`);
    }
    return;
  }

  // 1) 在线 + 预留位上限**还没到期望人数 Y**（严格小于）→ 不动；等于 Y 也要往下走
  if (online + current < target) return await quiet("below target");

  // 2) A < Y 减少 (Y - A)；A >= Y 增加 (A - Y)
  const delta = online < target ? -(target - online) : online - target;
  if (delta === 0) return await quiet("delta=0");

  // 3) 越界就整体不动（不夹到边界），并把原因写到面板上
  const next = current + delta;
  if (next < minSlots || next > maxSlots) {
    await db.setFlag(env.DB, LAST_AT_KEY, String(Date.now()));
    await db.setFlag(
      env.DB,
      LAST_RESULT_KEY,
      JSON.stringify({
        at: nowIso(),
        online,
        maxPlayers,
        from: current,
        to: next,
        target,
        delta,
        blocked: `超出 [${minSlots}, ${maxSlots}]`
      })
    );
    console.log(`[reserved-auto] blocked: ${current} -> ${next} 超出 [${minSlots}, ${maxSlots}]（不动）`);
    return;
  }

  // 4) 正常写回
  if (await writeBack(next, { delta })) {
    console.log(
      `[reserved-auto] online=${online} reserved ${current} -> ${next} ` +
        `(delta=${delta > 0 ? "+" : ""}${delta}, target=${target}, cap=${maxPlayers}, range=[${minSlots}, ${maxSlots}])`
    );
  }
}
