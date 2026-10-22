// 预留位数量自动调整（`maxReservedSlots`）
//
// 目的：让**预留位别占着没人用的名额**，同时保证**持卡的预留玩家随时进得来**。
// 预留位 R（`maxReservedSlots`）占掉的是**普通玩家**的容量：R 越大，普通玩家能进的位置越少。
//
// 关键量（每分钟都能算出来，不用加接口）：
//   A = 在线人数
//   C = 服务器上限（`maxPlayers`）
//   Y = 期望人数（`settings.reserved_auto_target`）
//   R = 当前预留位（`maxReservedSlots`）
//   U = **在线且持有有效预留位**的人数（`flags.reserved_valid` ∩ 在线名单）
//       —— 这就是「今天预留的人到底来没来」的量化口径（持卡 82 人 ≠ 今天真来了这么多）
//   W = **空着的预留位** = max(0, R − U)
//       —— 留着但没人在用；W 太大 = 白占普通玩家的名额，W = 0 = 预留位不够、持卡的人可能进不来
//
// 控制目标：**把 W 调到「目标空闲预留位数」**（面板可设，默认 2）：
//   每 X 分钟看一次，**每轮最多动 `step` 个**（面板可改，默认 1 = 老行为）：
//     ① `W > 目标`  → R **−gap**（空着的太多 → 收回，把名额还普通玩家）
//     ② `W < 目标`  → R **+gap**（空着的太少、预留位快用满 → 多留一点）
//        gap = |目标 − W|，但一轮最多走 `step` 个（差 5 个、step=2 → 这轮走 2）
//     ③ 人够/太多（`A >= Y`）时，允许 W 多空几个：目标临时变成 `目标 + 额外`（默认 +3）
//        —— 这就是「人太多就多留点预留位压一压普通玩家」，而且**涨到 `目标+额外` 就停**，
//           不会像固定步长那样一路顶到上限（半夜挂着一堆没意义的预留位）。
//     ④ 算出来的新值**超出 [下限, 上限]**（面板可设，默认 12 ~ 25）→ **按边界截断**
//        （例如 24 +2 但上限 25 → 只走到 25；不是「越界就不动」）
//     ⑤ 当前值已经在区间外（历史遗留）→ **自愈**：先拉回最近的边界
//
// 副产物：每轮往 `reserved_auto_log` 写一行（A / R / U / W / 目标 / 动作 / 原因），
// 面板「预留位自动调整」板块能看到最近若干行 —— 调阈值就看它。
//
// X / Y / 目标 W / 额外 / 下限 / 上限 / 每轮步进 都存 D1 `settings`（面板「预留位自动调整」板块可改），
// 留空/非法用 `config.ts` 默认值。运行时开关：D1 flag `reserved_auto`（**默认关**，只有显式 `'1'` 才开）。
//
// ⚠️ 写设置必须「**读全量 → 改一个字段 → PUT 回去**」（NW 面板自己的写法）：
// 只 PUT 要改的字段会把 serverName 之类清掉（见 rcon.ts 的 `setGameSettings` 注释）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { getGameSettings, setGameSettings } from "../shared/rcon";
import type { Env } from "../shared/types";
import { nowIso, beijingDayMinutes, type PlayerInfo } from "../shared/util";

/** 运行时开关：只有显式 `'1'` 才开（默认关，因为会自动改服务器配置） */
const AUTO_FLAG = "reserved_auto";
/** 上次**成功**调整的时间戳（毫秒）；用来做「每 X 分钟一次」节流 */
const LAST_AT_KEY = "reserved_auto_at";
/** 上次结果快照（JSON，面板上展示「上次调整」用） */
const LAST_RESULT_KEY = "reserved_auto_last";
/** `maxReservedSlots` 在 NW 侧允许的绝对范围（面板里就是 0~128） */
const NW_MIN_SLOTS = 0;
const NW_MAX_SLOTS = 128;
/** 观测历史保留天数（cron 自己清理） */
const LOG_KEEP_DAYS = 30;

/** 读面板上的数字设置（存 `settings` 的纯文本）；**留空/非法**才用兜底，`0` 是合法值；再夹到 [min,max] */
async function numSetting(env: Env, key: string, fallback: number, min: number, max: number): Promise<number> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  const n = raw === "" ? NaN : Number(raw); // ⚠️ 空串不能当 0（会被夹到下限）
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/**
 * 每分钟被 cron 调一次（`list` = 本轮在线玩家）。
 * 真正干活由「距上次成功调整满 X 分钟」控制，所以大部分分钟是**零 NW 请求**直接返回。
 */
export async function autoReservedSlots(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.reservedAutoEnabled) return; // 编译期总开关
  if ((await db.getFlag(env.DB, AUTO_FLAG)) !== "1") return; // 运行时开关（默认关）

  const online = list.length;
  const intervalMinutes = await numSetting(
    env,
    "reserved_auto_minutes",
    CONFIG.reservedAutoIntervalMinutes,
    1,
    1440
  );
  const target = await numSetting(env, "reserved_auto_target", CONFIG.reservedAutoTargetPlayers, 1, 1000);
  // 「空着的预留位」目标（W*）：平时维持这么多个空位（0 也合法 = 一个都不多留）
  const idleTarget = await numSetting(env, "reserved_auto_wtarget", CONFIG.reservedAutoIdleTarget, 0, NW_MAX_SLOTS);
  // 人够/太多时允许额外多空几个：W 的目标临时变成 W* + 这个数
  const idleExtra = await numSetting(env, "reserved_auto_wextra", CONFIG.reservedAutoIdleExtra, 0, NW_MAX_SLOTS);
  // 预留位数量的上下限（面板可配）：算出来越界**按边界截断**（不再整体不动）
  const minSlots = Math.min(
    NW_MAX_SLOTS,
    Math.max(NW_MIN_SLOTS, await numSetting(env, "reserved_auto_min", CONFIG.reservedAutoMinSlots, NW_MIN_SLOTS, NW_MAX_SLOTS))
  );
  const maxSlots = Math.max(
    minSlots,
    Math.min(NW_MAX_SLOTS, await numSetting(env, "reserved_auto_max", CONFIG.reservedAutoMaxSlots, NW_MIN_SLOTS, NW_MAX_SLOTS))
  );
  // 每轮**最多步进多少个**（面板可改；1 = 老行为）
  const step = Math.max(1, await numSetting(env, "reserved_auto_step", CONFIG.reservedAutoStep, 1, NW_MAX_SLOTS));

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
  //    否则「越界不动」会把它永久卡死（比如停在 47，之后任何 +小增量都 > 上限 → 永远不动）。
  if (current < minSlots || current > maxSlots) {
    const fixed = Math.min(maxSlots, Math.max(minSlots, current));
    if (await writeBack(fixed, { corrected: `从 ${current} 拉回区间 [${minSlots}, ${maxSlots}]` })) {
      console.log(`[reserved-auto] corrected: ${current} -> ${fixed}（拉回 [${minSlots}, ${maxSlots}]）`);
    }
    return;
  }

  // 1) 算今天真正在用预留位的人（U）→ 空着的（W）→ 目标（want）→ 动作
  const reservedIds = new Set(db.getReservedValid());
  const used = list.filter((p) => p.steamId && reservedIds.has(p.steamId)).length;
  const idle = Math.max(0, current - used);
  const boosted = online >= target; // 人够/太多 → 允许多空几个（压一压普通玩家）
  const want = idleTarget + (boosted ? idleExtra : 0);
  // 想要的变化量 = 缺口，一轮最多动 step 个（原先是固定 ±1）
  const gap = want - idle; // >0 = 空着的太少要加，<0 = 空着的太多要减
  const byStep = Math.max(-step, Math.min(step, gap));
  // 再按 [下限, 上限] **截断**：算出来会越过边界就只走到边界（允许的最大/最小变化量）
  const next = Math.max(minSlots, Math.min(maxSlots, current + byStep));
  const delta = next - current;
  const clamped = delta !== byStep;
  const reason =
    delta === 0
      ? `空着 ${idle} 个 = 目标 ${want}（${boosted ? "人多档" : "平时档"}）→ 不动`
      : delta < 0
        ? `空着 ${idle} 个 > 目标 ${want}（${boosted ? "人多档" : "平时档"}）→ 收回 ${-delta} 个` +
          (clamped ? `（受下限 ${minSlots} 截断）` : "")
        : `空着 ${idle} 个 < 目标 ${want}（${boosted ? "人多档" : "平时档"}）→ 多留 ${delta} 个` +
          (clamped ? `（受上限 ${maxSlots} 截断）` : "");

  // 观测历史：**每轮都写**（delta=0 也写），面板能看最近几行；每天清理一次老数据
  await db.insertReservedAutoLog(env.DB, { online, reserved: current, used, idle, want, delta, reason });
  const today = beijingDayMinutes(Date.now()).day;
  if ((await db.getFlag(env.DB, "reserved_auto_prune_day")) !== today) {
    await db.pruneReservedAutoLog(env.DB, LOG_KEEP_DAYS).catch(() => {});
    await db.setFlag(env.DB, "reserved_auto_prune_day", today);
  }

  if (delta === 0) {
    await db.setFlag(env.DB, LAST_AT_KEY, String(Date.now())); // 记时间戳，免得每分钟重复查设置
    await db.setFlag(
      env.DB,
      LAST_RESULT_KEY,
      JSON.stringify({ at: nowIso(), online, maxPlayers, from: current, to: current, target, used, idle, want, delta: 0, reason })
    );
    console.log(
      `[reserved-auto] idle: online=${online} reserved=${current} used=${used} idle=${idle} want=${want}（不动）`
    );
    return;
  }

  // 2) 写回（next 已经按 step 算好、并按 [下限, 上限] 截断过了）
  if (await writeBack(next, { delta, reason, used, idle, want, step })) {
    console.log(
      `[reserved-auto] online=${online} reserved ${current} -> ${next} ` +
        `(used=${used}, idle=${idle}, want=${want}, step=${step}, range=[${minSlots}, ${maxSlots}])｜${reason}`
    );
  }
}
