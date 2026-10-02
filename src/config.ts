// 全局配置（阈值/数值是占位，拿到真实数据后按分布调整）

export const CONFIG = {
  /** 玩家初始业力 */
  initialKarma: 100,
  /** 业力 <= 该值时进入踢出队列 */
  kickThreshold: 0,
  /** 规则求值语义：all = 全部规则累加扣分；short-circuit = 最上面的规则命中即停 */
  ruleSemantics: "all" as "all" | "short-circuit",

  /** 改名检测窗口（分钟） */
  renameWindowMinutes: 30,

  /** VAC 缓存（毫秒） */
  vacCacheTtlMs: 1000 * 60 * 60 * 6,
  /** VAC 重查间隔（毫秒）：新玩家或超过该间隔才查 Steam */
  vacRecheckMs: 1000 * 60 * 60 * 24,

  /** 「过远击杀」标签关键字：contextTags 里命中任一即视为过远（hub 端打标，按需增补） */
  tooFarTagKeywords: ["toofar", "too_far", "longrange", "long_range", "excessiverange", "farrange"],

  /** 判定阈值（占位，按真实数据校准） */
  // 改名：窗口内每 renameCountThreshold 次一组，每组扣 renameAmount（可叠加）
  renameCountThreshold: 3,
  renameAmount: 50,
  // VAC 历史扣分
  vacHistoryAmount: 20,
  // 过远击杀扣分
  tooFarKillAmount: 20,
  // 爆头率：> 60% 且击杀 > headshotMinKills 才扣 headshotAmount
  headshotPercentThreshold: 60,
  headshotMinKills: 15,
  headshotAmount: 100,
  // K/D：击杀数 >= kdMinKills 且 K/D > kdThreshold 且爆头率 > kdMinHeadshotPercent 才扣（排除载具玩家）
  kdMinKills: 13,
  kdThreshold: 20,
  kdAmount: 20,
  kdMinHeadshotPercent: 30,
  // 击杀总数：> 该值且爆头率 > killsMinHeadshotPercent 才扣（排除载具玩家）
  killsHighThreshold: 30,
  killsHighAmount: 20,
  killsMinHeadshotPercent: 55,

  // 直接踢规则：击杀 > kickMinKills 且 K/D >= kickMinKd 且爆头率 >= kickMinHeadshotPercent（疑似作弊）
  kickMinKills: 12,
  kickMinKd: 10,
  kickMinHeadshotPercent: 10,
  kickAmount: 100,

  /** 服务器「满人」判定阈值：当前玩家数 > 该值才开启检测（由每分钟 cron 更新 server_full flag） */
  serverFullThreshold: 95,

  /** 欢迎播报开关：false=暂停，true=开启 */
  welcomeEnabled: false,

  /** 欢迎播报列表（赞助商名单）：这些人进入对局/新局时播报「欢迎赞助商 xxx 进入游戏~」 */
  welcomeList: ["76561198242579804", "76561198144091246", "76561198995860944", "76561198438733793", "76561198277726099"]
};
