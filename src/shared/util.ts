// 通用小工具

/** 兼容 camelCase / PascalCase 双字段读取（Nightwatch 前端就是这么读的） */
export function pick<T>(obj: unknown, camel: string, pascal: string, fallback: T): T {
  if (obj == null || typeof obj !== "object") return fallback;
  const o = obj as Record<string, unknown>;
  const c = o[camel];
  const p = o[pascal];
  if (c !== undefined && c !== null && c !== "") return c as T;
  if (p !== undefined && p !== null && p !== "") return p as T;
  return fallback;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** 北京时间（UTC+8）的日期 `YYYY-MM-DD` 与当日分钟数（0..1439）。用于所有「北京时间到点」的定时任务 */
export function beijingDayMinutes(now: number): { day: string; minutes: number } {
  const d = new Date(now + 8 * 3600_000);
  return {
    day: d.toISOString().slice(0, 10),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes()
  };
}

/** 判断 contextTags 里是否命中任一关键字（忽略大小写） */
export function hasAnyTag(tags: unknown, keywords: string[]): boolean {
  if (!Array.isArray(tags)) return false;
  const lower = keywords.map((k) => k.toLowerCase());
  return tags.some((t) => {
    if (typeof t !== "string") return false;
    const s = t.toLowerCase();
    return lower.some((k) => s.includes(k));
  });
}

/** 按 cause 前缀给击杀分类：infantry / vehicle / buildable / other */
export function classifyCause(cause: string): string {
  const c = (cause || "").toLowerCase();
  if (c.startsWith("id.vehicle.") || c.startsWith("vehicle.variant.")) return "vehicle";
  if (c.startsWith("id.item.") || c.startsWith("id.buildtool.")) return "infantry";
  if (c.startsWith("id.buildable.")) return "buildable";
  return "other";
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

/** 后台查询接口鉴权：配置了 ADMIN_TOKEN 才校验，否则放行（仅开发期） */
export function authorized(request: Request, env: { ADMIN_TOKEN?: string }): boolean {
  // fail-closed：没配 token 的 Worker 不允许匿名读 /players /actions /karma（里面有 SteamID）
  if (!env.ADMIN_TOKEN) return false;
  const h = request.headers.get("Authorization") || "";
  return h === `Bearer ${env.ADMIN_TOKEN}`;
}

/**
 * 转发请求鉴权：配置了 token 才校验，否则放行（**仅开发期**）。
 *
 * 2026-10-23 起支持**双 token**：`FORWARD_TOKEN`（新的）+ `FORWARD_TOKEN_OLD`（轮换前的旧值）。
 * 原因：Nightwatch 的「转发到我们」配置里另存了一份 token，改面板 token 不会同步那份 →
 * 只设新值会让转发静默 401、击杀数据全丢。双 token 期间两边都能进，等确认转发已换成新值再删旧值。
 */
export function forwardAuthorized(request: Request, env: { FORWARD_TOKEN?: string; FORWARD_TOKEN_OLD?: string }): boolean {
  const accept = [env.FORWARD_TOKEN, env.FORWARD_TOKEN_OLD].filter((v): v is string => !!v);
  // fail-closed：一个都没配就拒绝（线上 FORWARD_TOKEN 已配置，实测错误 token 会 401）
  if (accept.length === 0) return false;
  const h = request.headers.get("Authorization") || "";
  return accept.some((t) => h === `Bearer ${t}`);
}

/** 在线玩家（/players 响应归一化后的形状） */
export interface PlayerInfo {
  steamId: string;
  name: string;
  faction: string;
  kills: number;
  deaths: number;
  /**
   * **本局局内入账**（Nightwatch /players 的 `cash` 字段）。
   * 注意：**不是**玩家身上的存款/余额，而是这一局赚到的钱，局内单调递增、换局归零。
   * 所以「一局赚了多少」直接取该局的**最大值**即可（见 `match_cash` 表）。
   */
  cash: number;
}

/** 解析 /players 响应（Nightwatch / Qonzer 的 {players:[...]} 结构） */
export function extractPlayerList(data: unknown): PlayerInfo[] {
  const o = (data ?? {}) as Record<string, unknown>;
  const arr = o.players;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p): p is Record<string, unknown> => p != null && typeof p === "object")
    .map((p) => ({
      steamId: String(p.steamId ?? ""),
      name: String(p.name ?? ""),
      faction: String(p.faction ?? ""),
      kills: Number(p.kills ?? 0) || 0,
      deaths: Number(p.deaths ?? 0) || 0,
      cash: Number(p.cash ?? p.Cash ?? 0) || 0
    }));
}

/** 从 /status 响应里取当前地图名（拿不到返回空串） */
export function extractMapName(data: unknown): string {
  const o = (data ?? {}) as Record<string, unknown>;
  return String(o.map ?? o.Map ?? "");
}

/**
 * 地图：落库/原始数据里存的是**世界名**（如 `Kavkazi` / `NorthAmerica` / `Europe`，
 * 即服务器 game.ini 里 `RotationEntries` 的 `Map=`），群友看的是**游戏内地图名**。
 *
 * ⚠️ `RotationEntries` 的 `Experiences`（`Bakurani_KOTH_02` / `Detroit_KOTH_01` / `Madrid_KOTH_01`）
 * 是**内部代号**，`Detroit` / `Madrid` 这类**不要展示**（游戏 `GET /v1/status` 的 `map` 给的才是地图名）。
 *
 * 对应（世界名 → 地图名）：
 *   `Kavkazi`      → **Bakurani**
 *   `NorthAmerica` → **Zestafona**
 *   `Europe`       → **Ozeti**
 *
 * **只用于展示**——落库仍存世界名（历史数据也能靠这里翻译，不必回填）。
 */
export const MAP_NAMES: Record<string, string> = {
  kavkazi: "Bakurani",
  northamerica: "Zestafona",
  europe: "Ozeti",
  russia: "Saburtulo" // 本服轮换里没有 Russia（未验证）；认不出的世界名原样返回
};

/** 世界名归一化：小写 + 去掉空格/下划线/横线（`North America` 与 `NorthAmerica` 都命中） */
function worldKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

/** 世界名 → 游戏内地图名；空值给「—」，认不出的世界名原样返回 */
export function mapDisplayName(raw: unknown): string {
  const name = String(raw ?? "").trim();
  if (!name) return "—";
  return MAP_NAMES[worldKey(name)] ?? name;
}

/**
 * 从 /status 响应里取**三个阵营分数之和**。
 * 返回 `null` = 这次响应里根本没有 `factionScores`（**不是** 0 分，别当成换局）。
 * ⚠️ 旧用途是「记分板清零 = 换局自检」，Season 2 起已废弃（match_state 是权威信号，
 * 且同图多局共用 matchId，记分板法判断不了同图换局）。现在没有调用方，仅保留备用。
 */
export function extractScoreTotal(data: unknown): number | null {
  const o = (data ?? {}) as Record<string, unknown>;
  const arr = o.factionScores;
  if (!Array.isArray(arr)) return null;
  let sum = 0;
  for (const f of arr) {
    if (f == null || typeof f !== "object") continue;
    sum += Number((f as Record<string, unknown>).score ?? 0) || 0;
  }
  return sum;
}

/**
 * 校验 /players 响应里「确实带 players 数组」。
 * 用来区分「服务器真的没人」和「接口软失败」（HTTP 200 但 body 是错误信息）。
 */
export function hasPlayersArray(data: unknown): boolean {
  if (data == null || typeof data !== "object") return false;
  return Array.isArray((data as Record<string, unknown>).players);
}

/** 从 /status 响应里取当前在线人数 */
export function extractPlayerCount(data: unknown): number {
  const o = (data ?? {}) as Record<string, unknown>;
  const players = (o.players ?? {}) as Record<string, unknown>;
  const n = Number(players.current ?? 0);
  return Number.isFinite(n) ? n : 0;
}


/**
 * 用量守卫：wardogs-guard 超额 $1 后往共享 KV 写 halt:<service>。
 * 返回非 null 表示该服务应停机；读 KV 失败按"未停"处理（守卫挂了不能连累游戏服）。
 */
export async function guardStopped(env: { GUARD?: KVNamespace }): Promise<string | null> {
  try {
    const [w, d] = await Promise.all([env.GUARD?.get('halt:workers'), env.GUARD?.get('halt:d1')]);
    return (w ?? d) ?? null;
  } catch {
    return null;
  }
}
