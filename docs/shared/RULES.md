# 判定规则系统（`src/hook/rules.ts`）

模型：**业力（karma）**。每个玩家初始 100 业力，**只减不增**；命中规则就扣对应分数；
每局（`matchId`）重置一次；业力 ≤ `CONFIG.kickThreshold`（0）→ **踢出** + 全服公告。

> ⚠️ 例外：**`frequent_rename` 命中即直接永久封禁**（规则带 `permanentBan` 标记 → 走 `banPlayer` 写 NW bans 表），
> 不走「业力 ≤ 0 才踢」。白名单（`whitelist` ∪ 赞助商 ∪ 有效预留位）豁免。

- 规则本体：[`src/hook/rules.ts`](../../src/hook/rules.ts)
- 阈值/扣分数值：[`src/shared/config.ts`](../../src/shared/config.ts)，字段说明见 [CONFIG.md](CONFIG.md#2-判定阈值--扣分)

## 规则清单（当前 10 条）

| # | 规则 id | 条件 | 扣分 |
| --- | --- | --- | --- |
| 1 | `frequent_rename` | `renameWindowMinutes`(30) 分钟窗口内同名 steamId 改名 ≥ `renameCountThreshold`(3) 次 | 100（且命中即**真封禁**） |
| 2 | `too_far_kill` | 有过远击杀（`contextTags` 命中 `TooFar` / `LongShot`） | 50 |
| 3 | `longshot_2x180` | **一局内** ≥2 次 距离 ≥180 m 的击杀（**只算 AK74M / M4 / WEPN_029**） | 50 |
| 4 | `longshot_3x150` | **一局内** ≥3 次 距离 ≥150 m 的击杀（同上三把枪） | 50 |
| 5 | `kd_hs_severe` | 击杀 > 10 且 K/D ≥ 10 且爆头率 ≥ 70%（**重度疑似作弊**） | 100 |
| 6 | `kd_hs_suspect` | 击杀 ≥ 15 且 K/D ≥ 12 且爆头率 ≥ 60%（**轻度疑似作弊**） | 50 |
| 7 | `kd_hs_extreme` | 击杀 ≥ 22 且 K/D ≥ 10 且爆头率 ≥ 20%（**刷杀组合**，专抓爆头率不夸张的高 K/D） | 100 |
| 8 | `headshot_rate_high` | 爆头率 ≥ 60% **且**击杀 ≥ 15 | 100 |
| 9 | `kd_high` | 击杀 ≥ 20 且 K/D > 7 **且**爆头率 ≥ 40% | 100 |
| 10 | `kills_high` | 击杀 > 25 **且**爆头率 > 45% **且**K/D ≥ 3.5 | 100 |

### VAC 墙：600 天内的 Steam 封禁 → 直接封（2026-10-21 改造）

原来的 `vac_history` 规则（`(NumberOfVACBans + NumberOfGameBans) × 50`）已删除，VAC / 游戏封禁改由 **Steam 风险检查**（cron `src/cron/region.ts`，**不受满人限制**）处理，判据是「**最近一次** Steam 封禁距今多少天」：

- Steam `DaysSinceLastBan` **> `steamBanRecencyDays`（默认 600 天）** → 视为过期，**整条不管**（不封、不上报联合库）；
- **≤ 600 天**且 `NumberOfVACBans + NumberOfGameBans >= steamBanMinBans`（默认 1，即最近 600 天内被 Steam 封过就够）→ **永久封禁**（`banPlayer`，写进 NW bans 表，按 `reason=steamrisk` 上报联合库）；
- 由独立开关 `region_vac`（D1 flag，**默认关**）控制，要时在后台面板打开；
- **VAC 白名单**（D1 `settings.vacWhitelist`）只豁免这一条（赞助商自动并入）；`steamWhitelist` 则豁免**全部** Steam 风险检查（区域/等级/私密/无资料页/VAC）。

> Steam 只提供账号级的 `DaysSinceLastBan`（最近一次封禁，VAC 与游戏封禁**共用**这一个值），没有逐条封禁的时间，所以时效只能按整账号滤。
> 已发出去的旧封禁不会自动重判；解封走 NW 面板或把 steamId 加进 `steamWhitelist`（会自动回溯解封）。

> 注：`players.vac_ban_count` / `players.game_ban_count` 仍由 hook 记录（展示用），但**不再产生业力事件**。
> 详见 [CONFIG.md §8](CONFIG.md#8-steam-账户风险区域--等级--私密--无资料页--vac-封禁记录regionts)。

## Rule 接口

```ts
export interface Rule {
  id: string;      // 规则唯一 id，会写进 karma_events 审计表
  label: string;   // 人类可读名（默认会写进封禁理由）
  banReason?: string; // 可选：命中后写进「封禁理由」的文案；不填则用 `${label}: ${reason}`
  permanentBan?: boolean; // 可选：命中即**真封禁**（banPlayer），不走「业力 ≤ 0 才踢」
  evaluate: (ctx: PlayerContext) => { hit: boolean; amount: number; reason: string };
}
```

**封禁理由怎么拼**（`src/hook/service.ts`）：

```
hits.map(h => h.banReason ?? `${h.label}: ${h.reason}`).join("; ")
```

→ 末尾再由 `rcon.banPlayer()` 统一追加 ` | 申诉请加群597583175`（超长时截断明细但保证后缀完整）。

想让某条规则封禁时**不暴露规则细节**，给它加 `banReason`（`frequent_rename` 已配成固定写 `cheat`）。
审计表 `karma_events` 仍保留完整的 `label` / `reason`，方便事后复盘。

## 新增一条规则

在 `RULES` 数组里加一项即可：

```ts
{
  id: "my_new_rule",
  label: "My new rule",
  evaluate: (c) =>
    c.kills > 50
      ? { hit: true, amount: 30, reason: `${c.kills} kills` }
      : { hit: false, amount: 0, reason: "" }
}
```

- **数组顺序 = 优先级**：`short-circuit` 模式下靠前的先触发；`all`（当前）模式下顺序无影响。
- **阈值放 `config.ts`、逻辑放 `rules.ts`**：阈值方便运营调，逻辑保持干净。
- `evaluate` 的入参 `ctx` 是 `PlayerContext`（[`src/shared/types.ts`](../../src/shared/types.ts)）：
  `steamId / name / kills / deaths / headshots / headshotPercent / killDeathRatio / tooFarKills / renameCount / vacBanned / vacBanCount / gameBanCount`。
  需要新字段（如「弹药消耗」「载具击杀」）→ 先在 `db.ts` 聚合出来，加到 `PlayerContext`。
- 加完必须跑 `npx tsc --noEmit`，然后 commit → push（CI 部署）。

## 重要机制：本局只扣一次

- **每条规则每局只扣一次**。命中后规则 id 写进 `players.fired_rules`，本局内不再重复扣。
- `fired_rules` 在**每局重置**（`maybeResetMatch`，`matchId` 变化时）时清空，同时 karma / 统计一起重置。
- **累加**：多条规则同时命中时分数相加（`ruleSemantics: "all"`），所以 100 + 50 直接到 0 → 封禁。
  ⚠️ 因此「轻度疑似(50)」+「过远击杀(50)」也能凑够 100 直接封。

## 已知副作用

⚠️ **`kill_death_ratio` 在 `deaths = 0` 时按 `= 击杀数` 计算**（`db.ts` 的
`CASE WHEN deaths > 0 THEN kills * 1.0 / deaths ELSE kills * 1.0 END`）。

所以「高击杀 + 0 死亡」会同时满足 `kd_hs_severe` / `kd_hs_suspect` / `kd_hs_extreme` / `kd_high` /
`kills_high` 多条规则 → 一条 50 分规则可能连带触发多条 100 分规则，直接秒封。

## 改阈值前先模拟影响

改完阈值**必须**先在 D1 上模拟一遍命中人数，确认没有异常大规模误伤（命令见 [OPERATIONS.md](OPERATIONS.md#模拟新阈值的命中人数)）。