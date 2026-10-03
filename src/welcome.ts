// 赞助商欢迎播报逻辑
//
// 核心原则：**只有确认名单可信时才允许改 flag**。
// 「拉取失败」和「服务器真的没人」是两回事，混淆会导致 flag 被误清，
// 恢复后重复播报欢迎。所以下面 resolveOnline 返回 null = 本次名单不可信 = flag 保持原样。

import { CONFIG } from "./config";
import * as db from "./db";
import { broadcast, getPlayers, getStatus, whisper, type RconResult } from "./rcon";
import type { Env } from "./types";
import { extractPlayerCount, extractPlayerList, hasPlayersArray } from "./util";

/**
 * 把 /players 响应变成「在线 steamId → 名字」映射。
 * 返回 null 表示这次名单**不可信**，调用方必须保持 flag 原样不动。
 *
 * 判定为可信需要同时满足：
 * 1. HTTP 请求成功（登录失败/网络异常/无 serverId/非 2xx 都算失败）
 * 2. 响应里确实带 players 数组（防 HTTP 200 + 错误 body 被当成空名单）
 * 3. 如果名单为空，再用 /status 的人数交叉验证：status 也说 0 人才算「真的没人」
 */
async function resolveOnline(env: Env, res: RconResult): Promise<Map<string, string> | null> {
  if (!res.ok) return null; // 1) 请求失败
  if (!hasPlayersArray(res.data)) return null; // 2) 结构不对，当失败处理

  const list = extractPlayerList(res.data);
  if (list.length === 0) {
    // 3) 空名单要交叉验证：服务器重启/换图瞬间也会返回空数组
    const st = await getStatus(env);
    if (!st.ok) return null; // status 也拿不到 → 不敢判空，保持原样
    if (extractPlayerCount(st.data) > 0) return null; // status 说有人 → 名单不可信
  }

  const online = new Map<string, string>();
  for (const p of list) {
    if (p.steamId) online.set(p.steamId, p.name);
  }
  return online; // 空 Map = 已确认服务器真的没人
}

function welcomeText(name: string): string {
  return `欢迎赞助商 ${name} 进入游戏~`;
}

const ENTER_MSG =
  "欢迎来到WDCN, 本服禁止圈外攻击卡车, 禁止圈外与卡圈边地雷, 圈内不受限制 圈边缓冲100米 NO ATTACKING NOR MINING TRUCKS OOCZ! CZ BUFFERS 100METERS MORE 如遇疑似外挂可前往oopz 651916提交录屏举报，对于特别明显的作弊亦可接受截图证据，被证实的作弊者将被官方同步永封 本服务器反作弊较为严格, 漏封少, 误封多, 无证据禁止鉴挂影响公屏氛围, 违者封禁1日, 如需免排权限请加群私聊群主";

/**
 * 新对局时（matchId 变化）：欢迎所有在线的赞助商，设置 flag。
 * - 在线 → 发欢迎 + flag=1（加入 welcome_flagged）
 * - 离线 → flag=0（不加入 welcome_flagged，即清空）
 * - 名单不可信 → flag 保持原样，不清也不发
 */
export async function welcomeOnNewMatch(env: Env): Promise<void> {
  if (!CONFIG.welcomeEnabled) return;
  if (CONFIG.welcomeList.length === 0) return;

  const online = await resolveOnline(env, await getPlayers(env));
  if (!online) return;

  const flagged: string[] = [];
  for (const id of CONFIG.welcomeList) {
    if (online.has(id)) {
      await broadcast(env, welcomeText(online.get(id) || id));
      await whisper(env, id, ENTER_MSG);
      flagged.push(id);
    }
  }
  await db.setFlag(env.DB, "welcome_flagged", flagged.join(","));
}

/**
 * 每分钟轮询（同一局内）：按 flag + 在线状态做状态迁移。
 * - flag=1 且在线 → 不动
 * - flag=1 且离线 → flag=0
 * - flag=0 且离线 → 保持 0
 * - flag=0 且在线 → flag=1 + 发欢迎 + 发进服悄悄话
 * - 名单不可信 → 整个轮询跳过，flag 保持原样
 */
export async function welcomePoll(env: Env, res: RconResult): Promise<void> {
  if (!CONFIG.welcomeEnabled) return;
  if (CONFIG.welcomeList.length === 0) return;

  const online = await resolveOnline(env, res);
  if (!online) return;

  const flagged = new Set((await db.getFlag(env.DB, "welcome_flagged") ?? "").split(",").filter(Boolean));

  for (const id of CONFIG.welcomeList) {
    const isOnline = online.has(id);
    const isFlagged = flagged.has(id);

    if (isFlagged && isOnline) {
      continue;
    } else if (isFlagged && !isOnline) {
      flagged.delete(id);
    } else if (!isFlagged && isOnline) {
      await broadcast(env, welcomeText(online.get(id) || id));
      await whisper(env, id, ENTER_MSG);
      flagged.add(id);
    }
  }

  await db.setFlag(env.DB, "welcome_flagged", [...flagged].join(","));
}