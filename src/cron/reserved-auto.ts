// 预留位数量自动调整（`maxReservedSlots`）
//
// 目的：把服务器人数往「期望人数 Y」上带。
// 预留位上限 R（`maxReservedSlots`）相当于**给 VIP 留出来的容量**：R 越大，普通玩家可用的位置越少；
// R 越小，普通玩家越容易挤进来。所以：
//
//   每 X 分钟看一次（在线人数 A、预留位上限 R、期望人数 Y、服务器上限 C = `maxPlayers`）：
//   1) `A >= Y`               → R **+1**（人够/太多 → 收紧，无脑加，到上限为止）
//      `A <  Y` 且 `A+R >= C`  → R **-1**（普通玩家的位置被预留位占满 = 就是它挡着人 → 放开）
//      `A <  Y` 且 `A+R <  C`  → R **-1**（空闲回落：没人用得上的预留位收回来）
//      —— **每轮只动 1 个**（恒为 1，不算差值）
//   2) 算出来的新值如果**超出 [下限, 上限]**（默认 12 ~ 25）→ **整体不动**（不是夹到边界！）
//   3) 当前值已经在区间外 → 先自愈拉回最近的边界。
//
// ⚠️ 「是不是预留位挡着人」的判据是 **A + R >= C**：R 占掉的是普通玩家的容量，
//    所以只有「普通玩家的位置已经占满」时，人少才可能是预留位造成的。人少但还有空位
//    （半夜没人上）就不是预留位的问题 —— 那种情况**不因为人少去减**，只把**没人用得上的**
//    预留位慢慢收回（空闲回落，flag `reserved_auto_decay` 可关），
//    避免傍晚涨上去之后整夜挂着一堆没意义的预留位。
//
// 历史：先是 `A + R <= C 就不动` 的差值算法（按 `Y−A` 一次调到位），后来简化成「只看 A 与 Y、每轮 ±1」，
// 现在是这一版：**分清人少是不是预留位的锅** + 空闲回落。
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

  /** 空闲回落开关（D1 flag，默认开）：预留位**没在挡人**时，每轮 -1 把它收回来 */
  const decayOn = (await db.getFlag(env.DB, "reserved_auto_decay")) !== "0";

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

  // 1) 分三种情况决定这一轮往哪边挪 **1 个**（每轮只动 1 个）：
  //    ① 人够 / 太多（A >= Y）           → 收紧：R + 1（无脑加，到上限为止）
  //    ② 人少，且**预留位确实在挡人**      → 放开：R - 1
  //       判据：`A + R >= C`（C = 服务器上限）—— 普通玩家可用的位置已经占满，
  //       再多的人进不来就是因为预留位占着 → 这才是「预留位的锅」。
  //    ③ 人少，但**预留位没在挡人**（还有空位）→ 人少跟预留位无关：
  //       - 默认（空闲回落开着）→ 还是 R - 1，把没人用得上的预留位慢慢收回
  //         （不然傍晚涨上去，整夜挂着一堆预留位 —— 半夜那些预留位没意义）；
  //       - 回落关掉 → 什么都不做（严格按「不是预留位的问题就不变」）。
  const crowded = online + current >= maxPlayers;
  let delta: number;
  let reason: string;
  if (online >= target) {
    delta = 1;
    reason = `人够/太多（A ${online} >= Y ${target}）→ 收紧`;
  } else if (crowded) {
    delta = -1;
    reason = `人少且预留位在挡人（A+R ${online + current} >= C ${maxPlayers}）→ 放开`;
  } else if (decayOn) {
    delta = -1;
    reason = `人少且没挡人（A+R ${online + current} < C ${maxPlayers}）→ 空闲回落`;
  } else {
    await db.setFlag(env.DB, LAST_AT_KEY, String(Date.now())); // 记时间戳，免得每分钟重复查设置
    console.log(
      `[reserved-auto] idle: online=${online} reserved=${current} sum=${online + current} ` +
        `cap=${maxPlayers} target=${target}（没挡人 + 回落已关 → 不动）`
    );
    return;
  }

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
        reason,
        blocked: `超出 [${minSlots}, ${maxSlots}]`
      })
    );
    console.log(`[reserved-auto] blocked: ${current} -> ${next} 超出 [${minSlots}, ${maxSlots}]（不动）｜${reason}`);
    return;
  }

  // 4) 正常写回
  if (await writeBack(next, { delta, reason })) {
    console.log(
      `[reserved-auto] online=${online} reserved ${current} -> ${next} ` +
        `(delta=${delta > 0 ? "+" : ""}${delta}, target=${target}, cap=${maxPlayers}, range=[${minSlots}, ${maxSlots}])｜${reason}`
    );
  }
}
