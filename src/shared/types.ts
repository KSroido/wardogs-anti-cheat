// 数据模型与运行环境绑定

export interface Env {
  DB: D1Database;
  /** 转发鉴权 token：Nightwatch 转发请求带 `Authorization: Bearer <FORWARD_TOKEN>`（未配置则放行，仅开发期）。 */
  FORWARD_TOKEN?: string;
  /** 轮换前的旧转发 token（**过渡用**）：2026-10-23 起双 token 都收，等确认 NW 转发已换新值后删掉 */
  FORWARD_TOKEN_OLD?: string;
  /** Steam Web API key，用于查 VAC。未配置则跳过 VAC 检测。 */
  STEAM_API_KEY?: string;
  /** 后台查询接口的鉴权 token。未配置则查询接口不鉴权（仅开发期）。 */
  ADMIN_TOKEN?: string;
  /** Nightwatch 工作台用户名（登录拿 JWT，用于服务器状态/封禁/公告/玩家列表） */
  NIGHTWATCH_USERNAME?: string;
  /** Nightwatch 工作台密码 */
  NIGHTWATCH_PASSWORD?: string;
  /** 可选：封禁发生时 POST 一条通知到该 webhook（Discord/Telegram/Server酱等） */
  NOTIFY_WEBHOOK?: string;
  /** 联合 Ban（wardogs-ban-share）API key，`wdb_…`；不配则跳过联邦库对照与上报 */
  BAN_SHARE_KEY?: string;
  /** 联合 Ban API base（默认 https://wardogs.ksroido.art/api/ban-share/v1） */
  BAN_SHARE_URL?: string;
  /** 本服在联合库里的 server id（组 key 提交时必须带；默认 wardogs） */
  BAN_SHARE_SERVER_ID?: string;
  /** Qonzer API key（查服务器/对局信息） */
  QONZER_API_KEY?: string;
  /**
   * Service binding → 换边守卫 Worker（`wardogs-anticheat-switch`）。
   * 换边守卫自己的 cron 在 CF 上不触发（新 Worker 的已知问题），改由主 cron 每分钟主动调用它。
   */
  SWITCH?: Fetcher;
  /** 用量守卫 KV：halt:workers / halt:d1 存在时停止收转发 / 停止 cron（不再产生新用量） */
  GUARD?: KVNamespace;
}

// Nightwatch 转发来的击杀事件（内部归一化后的形状，字段来源见 docs/shared/DATA_FORMAT.md）
export interface KillEvent {
  at?: string;
  matchSeconds?: number;
  matchId?: string;
  serverId?: string;
  serverName?: string;
  map?: string;
  killer?: string;
  killerSteamId?: string;
  killerFaction?: string;
  victim?: string;
  victimSteamId?: string;
  victimFaction?: string;
  weapon?: string;
  cause?: string;
  /** 击杀分类：infantry / vehicle / buildable / other（由 cause 前缀判定） */
  killClass?: string;
  headshot?: boolean;
  hitPart?: string;
  suicide?: boolean;
  /** 击杀者与被击杀者同阵营（feed `teamkill` 字段，Season 2 起提供） */
  teamkill?: boolean;
  /** 击杀距离（米；feed `distance` 单位是厘米，换算后落库） */
  distanceM?: number | null;
  note?: string;
  raw?: unknown;
}

export interface PlayerRow {
  steam_id: string;
  name: string;
  faction: string | null;
  karma: number;
  fired_rules: string | null;
  rename_deducted: number | null;
  vac_banned: number;
  vac_ban_count: number;
  /** Steam 游戏封禁数（NumberOfGameBans，如 CS Overwatch），与 VAC 封禁分开统计 */
  game_ban_count: number;
  days_since_last_ban: number | null;
  community_banned: number;
  /** 区域是否允许：1=允许（默认），0=区域不合规（非中国/港澳台/新加坡） */
  region_allow: number;
  vac_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StatsRow {
  steam_id: string;
  kills: number;
  deaths: number;
  headshots: number;
  headshot_percent: number;
  kill_death_ratio: number;
  /** 本局「≥180 m 击杀」次数（只算 AK74M / M4 / WEPN_029） */
  long180_kills: number;
  /** 本局「≥150 m 击杀」次数（同上三把枪） */
  long150_kills: number;
  last_kill_at: string | null;
  updated_at: string;
}

/**
 * 一局里某个玩家的**局内入账**采样（`match_cash` 表）。
 * `cash` 是 Nightwatch `/players` 的 `cash` 字段 = 本局赚到的钱（不是存款），局内单调递增、换局归零；
 * 入库时按 `MAX(旧值, 新值)` 合并，所以**幂等**，中途退出的人最后一份样本也留着。
 */
export interface MatchCashSample {
  matchId: string;
  steamId: string;
  name: string;
  faction: string;
  map: string;
  cash: number;
  at: string;
}

/**
 * 对局内**阵营总金钱**时间序列的一个点（每分钟每阵营一条，`/cash` 的 CASH THIS MATCH 图用）。
 *
 * `cash` = 这一刻**当前在场**该阵营所有玩家 `cash` 之和（会随进出服波动，NW 面板同款算法）；
 * `players` = 这一刻该阵营被采样到的人数。
 */
export interface MatchCashSeriesPoint {
  faction: string;
  cash: number;
  players: number;
}

// 判定规则使用的玩家上下文
export interface PlayerContext {
  steamId: string;
  name: string;
  kills: number;
  deaths: number;
  headshots: number;
  headshotPercent: number; // 0-100
  killDeathRatio: number;
  /** 本局 ≥180 m 击杀次数（只算 AK74M / M4 / WEPN_029） */
  long180Kills: number;
  /** 本局 ≥150 m 击杀次数（同上三把枪） */
  long150Kills: number;
  renameCount: number; // 窗口内改名次数
  vacBanned: boolean;
  vacBanCount: number;
  /** Steam 游戏封禁数（NumberOfGameBans） */
  gameBanCount: number;
}

export interface RuleHit {
  ruleId: string;
  label: string;
  amount: number;
  reason: string;
  /** 可选：封禁理由文案（覆盖默认的 `${label}: ${reason}`），用于不想暴露规则细节的规则 */
  banReason?: string;
  /** 命中后走**真封禁**（`banPlayer` → NW bans 表）而不是按业力踢出。见 `rules.ts` 的 frequent_rename */
  permanentBan?: boolean;
}

export interface Evaluation {
  hits: RuleHit[];
  total: number;
}
