// 进服私聊：消费 kill feed 的实时 `player_joined` 事件，给玩家单独发一句悄悄话。
// 这样玩家一进服就会收到规则（Season 2 起不再轮询 Nightwatch /server-log 的 team 事件）。
// 例外：**不发进服须知**的人见 config.joinMessageExempt + 赞助商两名单 + 有效预留位；
//       永久赞助商（VIP）仍会收到全服欢迎广播。
//
// 数据流：游戏服 → Nightwatch → POST hook（ingest 落 feed_events 表，UNIQUE(event_id) 去重）
//        → 本模块每分钟沿 D1 游标 feed_cursor_player_joined 消费（player_left 归 leave.ts）。
//
// 去重/并发（与旧版同思路，游标从「{id,at} JSON」简化成纯数字 id）：
//   - 逐条原子推进游标（claimFlag），重叠的两轮 cron 只有一个能抢到同一批事件；
//   - 首次运行只落游标、不回补历史（避免上线瞬间给当前在线的人一次性刷屏）。
//
// ⚠️ 与旧版 team(Picked) 事件的差异：feed 没有「选队」事件，触发点提前到「真·进服」——
//   玩家在选队界面挂机的那段时间也会收到。旧版针对「一次加载两条 team」的
//   joinEventRepeatGuardMinutes 现在防的是「几秒内退出重进」，语义不变。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast, whisper } from "../shared/rcon";
import type { Env } from "../shared/types";
import { claimWelcome, vipWelcomeText, welcomeText } from "../shared/welcome";

const SENT_KEY = "join_last_sent";
/** 暖服提示「每人每天一次」的已发名单：{ "2026-10-05": ["765...", ...] } */
const TIP_SENT_KEY = "warmup_tip_sent";

/** 东八区当天日期（暖服提示去重用） */
function todayCst(now: number): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

async function loadTipSent(env: Env, today: string): Promise<Set<string>> {
  try {
    const raw = await db.getFlag(env.DB, TIP_SENT_KEY);
    const v = raw ? JSON.parse(raw) : null;
    const list = v && typeof v === "object" ? (v as Record<string, unknown>)[today] : null;
    return new Set(Array.isArray(list) ? list.map((x) => str(x)).filter(Boolean) : []);
  } catch {
    return new Set<string>();
  }
}

async function saveTipSent(env: Env, today: string, sent: Set<string>): Promise<void> {
  // 只留今天这份（昨天的没必要留）
  await db.setFlag(env.DB, TIP_SENT_KEY, JSON.stringify({ [today]: [...sent] }));
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  return v == null ? "" : String(v);
}

function parseSent(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * 进服私聊的须知文案：**优先 D1 `settings.joinMessages`**（面板「名单」区，每行一条、可随时改），
 * 面板留空时回退 `config.ts` 的 `joinMessages` 默认值。
 */
function joinMessages(): string[] {
  const fromDb = db.getList("joinMessages");
  return (fromDb.length ? fromDb : CONFIG.joinMessages).map((p) => p.trim()).filter(Boolean);
}

/** 进服私聊：第一条立即发，其余每条间隔 gapSeconds 秒（用 ctx.waitUntil 放后台，不阻塞 cron） */
async function sendJoinMessage(env: Env, steamId: string, ctx?: ExecutionContext) {
  const parts = joinMessages();
  if (parts.length === 0) return { ok: false, status: 0, data: { error: "empty message" } };

  const first = await whisper(env, steamId, parts[0]);
  if (!first.ok || parts.length === 1) return first;

  const gapMs = Math.max(0, CONFIG.joinMessageGapSeconds) * 1000;
  const rest = parts.slice(1);
  const task = async () => {
    for (const p of rest) {
      if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
      try {
        await whisper(env, steamId, p);
      } catch (e) {
        const err = e as Error;
        await db.logError(env.DB, "join-message", `delayed whisper to ${steamId} failed: ${String(err.message ?? err)}`);
      }
    }
  };
  if (ctx) ctx.waitUntil(task());
  else await task();
  return first;
}

/**
 * 消费一批 feed 事件（player_joined / player_left），返回这批里最后一条的 id。
 *
 * 游标逐条原子推进：处理一条之前先把 `feed_cursor_<type>` 从「本轮读到的值」改成「这条事件 id」，
 * 抢到才处理。代价：抢到锁之后进程挂了，这条事件不会再补发 —— 丢一条提示远比发两遍好。
 */
async function consumeType(
  env: Env,
  ctx: ExecutionContext | undefined,
  type: "player_joined",
  opts: {
    sent: Record<string, number>;
    tipOn: boolean;
    tipSent: Set<string>;
    tipDirty: { v: boolean };
    now: number;
    cap: number;
  }
): Promise<void> {
  const cursor = await db.getFeedCursor(env.DB, type);
  const rows = await db.listFeedEvents(env.DB, type, cursor, 100);
  if (rows.length === 0) return;

  // 首次运行（游标 = 0 且表里已有历史）：只落游标、不回补历史
  if (cursor === 0) {
    await db.setFeedCursor(env.DB, type, rows[rows.length - 1].id);
    return;
  }

  const maxAgeMs = CONFIG.joinMessageMaxAgeMinutes * 60_000;
  const repeatGuardMs = CONFIG.joinEventRepeatGuardMinutes * 60_000;
  const cooldownMs = CONFIG.joinMessageCooldownMinutes * 60_000;
  // 进服须知豁免：硬编码名单 ∪ 赞助商（vipList/welcomeList）∪ 有效预留位
  const exempt = new Set<string>([...CONFIG.joinMessageExempt, ...db.getExemptList("whitelist")]);
  const vipList = new Set(db.getList("vipList"));
  const sponsorList = new Set(db.getList("welcomeList"));

  let owned = cursor;
  let count = 0;

  for (const row of rows) {
    if (opts.cap > 0 && count >= opts.cap) break; // 达到单轮上限：不推进游标，剩余下一轮继续

    const t = Date.parse(row.at);
    if (!(await db.claimFeedCursor(env.DB, type, owned, row.id))) break; // 丢锁 → 另一轮在处理同一批
    owned = row.id;
    count++;

    if (maxAgeMs > 0 && Number.isFinite(t) && opts.now - t > maxAgeMs) continue; // 太旧不补发

    const steamId = row.steam_id;
    const name = row.player_name || steamId;

    // 暖服提示：每人每天一次，与规则私聊的豁免/冷却互不影响（VIP 也照发——挂机买页防踢提示对谁都重要）
    if (opts.tipOn && !opts.tipSent.has(steamId)) {
      const t0 = await whisper(env, steamId, CONFIG.warmupTipMessage.trim());
      if (t0.ok) {
        opts.tipSent.add(steamId);
        opts.tipDirty.v = true;
      }
    }

    // ⚠️ 发之前先查豁免：服主 / 赞助商 / 有效预留位 **不发进服须知**，但欢迎广播照发：
    //   VIP（永久赞助商）→ 专属标语；普通赞助商（welcomeList）→ 普通标语。
    if (exempt.has(steamId)) {
      if (CONFIG.welcomeEnabled) {
        const isVip = vipList.has(steamId);
        if (isVip || sponsorList.has(steamId)) {
          if (await claimWelcome(env, steamId, opts.now)) {
            const b = await broadcast(env, isVip ? vipWelcomeText(name) : welcomeText(name));
            if (b.ok) opts.sent[steamId] = opts.now;
          }
        }
      }
      continue;
    }

    if (repeatGuardMs > 0 && opts.now - (opts.sent[steamId] ?? 0) < repeatGuardMs) continue; // 几秒内重复进服
    if (cooldownMs > 0 && opts.now - (opts.sent[steamId] ?? 0) < cooldownMs) continue; // 冷却窗口内跳过

    // 普通玩家：私聊进服须知（分条，条间按 joinMessageGapSeconds 间隔）
    // （到这里的一定不是豁免名单里的人；赞助商 welcomeList 在上面的豁免分支里已处理）
    const r = await sendJoinMessage(env, steamId, ctx);
    if (r.ok) opts.sent[steamId] = opts.now;
  }

  if (owned > cursor) await db.setFeedCursor(env.DB, type, owned);
}

/**
 * 每分钟：把**新的** player_joined 事件变成逐人私聊。feed 断供时表里没有新行，自然什么都不做。
 * （player_left 的游标与播报归 leavePoll。）
 *
 * `onlineCount`：当前在线人数（由 jobs 传入），用于判断是不是暖服期（人数 <= warmupTipMaxPlayers），
 * 暖服期玩家进服时额外给一条**每人每天一次**的暖服提示悄悄话。
 */
export async function joinPoll(env: Env, ctx?: ExecutionContext, onlineCount = 0): Promise<void> {
  const rulesOn = CONFIG.joinMessageEnabled && joinMessages().length > 0;
  // 文案**优先 D1 `settings.warmupTip`**（面板「暖服提示悄悄话」可改），留空回退 config.ts 的默认值
  const tipConfigured = (await db.getSetting(env.DB, "warmupTip")) ?? "";
  const tipText = (tipConfigured.trim() || CONFIG.warmupTipMessage).trim();
  // 暖服提示：开关开、文案非空、当前有人且处于暖服期（人数 <= 上限）
  const tipOn =
    CONFIG.warmupTipEnabled &&
    tipText.length > 0 &&
    onlineCount > 0 &&
    onlineCount <= CONFIG.warmupTipMaxPlayers &&
    (await db.getFlag(env.DB, "warmup_tip")) !== "0";
  if (!rulesOn && !tipOn) return;

  const now = Date.now();
  const sent = parseSent(await db.getFlag(env.DB, SENT_KEY));

  const tipToday = todayCst(now);
  const tipSent = tipOn ? await loadTipSent(env, tipToday) : new Set<string>();
  const tipDirty = { v: false };

  const opts = {
    sent,
    tipOn,
    tipSent,
    tipDirty,
    now,
    cap: CONFIG.joinMessageMaxPerRun
  };

  // player_joined：私聊 + 欢迎。player_left 的游标归 leavePoll 推进（admin_leave 关着时它也只推游标、不播报）
  await consumeType(env, ctx, "player_joined", opts);

  // 暖服提示已发名单落盘（只在本轮真发出去时写）
  if (tipDirty.v) await saveTipSent(env, tipToday, tipSent);

  // 清理冷却表：只保留还在冷却窗口内的记录（至少留 1 小时）
  if (Object.keys(sent).length) {
    const keepMs = Math.max(CONFIG.joinMessageCooldownMinutes, CONFIG.joinEventRepeatGuardMinutes, 60) * 60_000;
    const pruned: Record<string, number> = {};
    for (const [id, ts] of Object.entries(sent)) {
      if (now - ts <= keepMs) pruned[id] = ts;
    }
    await db.setFlag(env.DB, SENT_KEY, JSON.stringify(pruned));
  }
}
