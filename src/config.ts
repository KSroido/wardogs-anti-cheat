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

  /** 「过远击杀」标签关键字：contextTags 里命中任一即视为过远（Nightwatch 打标，忽略大小写） */
  tooFarTagKeywords: ["toofar", "longshot"],

  /** 判定阈值 */
  // 改名：renameWindowMinutes 窗口内改名 >= renameCountThreshold 次 → 直接扣 renameAmount
  renameCountThreshold: 3,
  renameAmount: 100,
  // VAC 历史扣分
  vacHistoryAmount: 50,
  // 过远击杀（TooFar / LongShot）扣分
  tooFarKillAmount: 50,
  // 爆头率：>= headshotPercentThreshold 且击杀 >= headshotMinKills → 扣 headshotAmount
  headshotPercentThreshold: 60,
  headshotMinKills: 15,
  headshotAmount: 100,
  // K/D：击杀 >= kdMinKills 且 K/D > kdThreshold 且爆头率 >= kdMinHeadshotPercent → 扣 kdAmount
  kdMinKills: 20,
  kdThreshold: 7,
  kdAmount: 100,
  kdMinHeadshotPercent: 40,
  // 击杀总数：击杀 > killsHighThreshold 且爆头率 > killsMinHeadshotPercent 且 K/D >= killsMinKd → 扣 killsHighAmount
  killsHighThreshold: 25,
  killsHighAmount: 100,
  killsMinHeadshotPercent: 45,
  killsMinKd: 3.5,

  // 重度疑似作弊：击杀 >= severeMinKills 且 K/D >= severeMinKd 且爆头率 >= severeMinHeadshotPercent → 扣 severeAmount
  severeMinKills: 10,
  severeMinKd: 10,
  severeMinHeadshotPercent: 56,
  severeAmount: 100,
  // 轻度疑似作弊：击杀 >= suspectMinKills 且 K/D >= suspectMinKd 且爆头率 >= suspectMinHeadshotPercent → 扣 suspectAmount
  suspectMinKills: 15,
  suspectMinKd: 12,
  suspectMinHeadshotPercent: 20,
  suspectAmount: 50,

  /** 服务器「满人」判定阈值：当前玩家数 > 该值才开启检测（由每分钟 cron 更新 server_full flag） */
  serverFullThreshold: 95,

  /** 高手白名单：名单内的 steamId 初始业力用 whitelistKarma（更高），但**规则照常判定** */
  whitelist: ["76561198074392042"], // Kinja
  /** 白名单玩家的初始/每局重置业力（比普通玩家多 whitelistKarma - initialKarma 的缓冲） */
  whitelistKarma: 150,

  /** 封禁理由（ban reason）末尾统一追加的申诉提示；留空则不追加 */
  banReasonSuffix: "申诉请加群",
  /** 封禁理由最大字符数（含后缀）。超长时截断规则明细，保证后缀一定保留 */
  banReasonMaxLength: 160,

  /** 单条 whisper 最大字符数（Nightwatch 实测：256 通过、257 返回 400；ASCII/CJK 都按字符计） */
  whisperMaxLength: 256,

  /** 欢迎播报开关：false=暂停，true=开启 */
  welcomeEnabled: true,

  /** 欢迎播报列表（赞助商名单）：这些人进入对局/新局时播报「欢迎赞助商 xxx 进入游戏~」 */
  welcomeList: ["76561198242579804", "76561198144091246", "76561198995860944", "76561198438733793", "76561198277726099","76561198395039591"],

  /** 永久赞助商（大老板）名单：进服/新局时播报更高规格的专属标语，优先于 welcomeList（同一个人只播 VIP 那句）；VIP **不发私聊规则**，只发全服欢迎 */
  vipList: ["76561198962361295"],

  /** 进服私聊开关：false=暂停，true=开启 */
  joinMessageEnabled: true,
  /**
   * 触发私聊的日志事件类型（不用 join）：
   *   team   = 游戏加载后选队（Nightwatch UI 显示为 Picked）
   *   switch = 换边
   * 两者合计覆盖「每次加载完 + 换边」。每个事件每局只发一次（按事件 id 去重）。
   */
  joinEventKinds: ["team", "switch"],
  /** 进服私聊内容：按数组顺序分条发送，条与条之间间隔 joinMessageGapSeconds 秒；空数组=不发送 */
  joinMessages: [
    "欢迎来到WDCN, 本服禁止圈外攻击卡车, 禁止圈外与卡圈边地雷, 圈内不受限制 圈边向内缓冲100米 卡车先手除外NO ATTACKING NOR MINING TRUCKS OOCZ! CZ BUFFERS 100METERS MORE 如遇疑似外挂可前往oopz 651916提交录屏举报，对于特别明显的作弊亦可接受截图证据，被证实的作弊者将被官方同步永封 ",
    "本服务器反作弊较为严格, 漏封少, 误封多, 如遇误封请加群申诉, 每日下午暖服时前20人赠送2日免排队权限+抽一张加速器周卡; 如需额外免排队权限/赞助服务器请加群私聊群主"
  ],
  /** 进服私聊分条之间的间隔（秒）；0=连发 */
  joinMessageGapSeconds: 10,
  /** 同一玩家两次进服私聊的最小间隔（分钟）。0 = 不限制（每次进服/重进都发）；>0 可防连点/重连刷屏 */
  joinMessageCooldownMinutes: 0,
  /** 进服事件超过该分钟数不再补发（worker 停机过久时避免一次性刷屏）；0 = 不限制 */
  joinMessageMaxAgeMinutes: 30,
  /** 单次 cron 最多给多少人发（防服务器重启瞬间几十人同时进服打爆子请求上限/超时）；0 = 不限制。剩余下一分钟继续 */
  joinMessageMaxPerRun: 15
};

/** 取玩家的初始/重置业力：白名单内用 whitelistKarma，其他人用 initialKarma */
export function initialKarmaFor(steamId: string): number {
  return CONFIG.whitelist.includes(steamId) ? CONFIG.whitelistKarma : CONFIG.initialKarma;
}
