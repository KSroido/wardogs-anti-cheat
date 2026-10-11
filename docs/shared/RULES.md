# 判定规则系统（`src/hook/rules.ts`）

模型：**业力（karma）**。每个玩家初始 100 业力，**只减不增**；命中规则就扣对应分数；
每局（`matchId`）重置一次；业力 ≤ `CONFIG.kickThreshold`（0）→ **踢出** + 全服公告。

> ⚠️ 例外：**`frequent_rename` 命中即直接永久封禁**（规则带 `permanentBan` 标记 → 走 `banPlayer` 写 NW bans 表），
> 不走「业力 ≤ 0 才踢」。白名单（`whitelist` ∪ 赞助商 ∪ 有效预留位）豁免。

- 规则本体：[`src/hook/rules.ts`](../../src/hook/rules.ts)
- 阈值/扣分数值：[`src/shared/config.ts`](../../src/shared/config.ts)，字段说明见 [CONFIG.md](CONFIG.md#2-判定阈值--扣分)

## 规则清单（当前 9 条）

| # | 规则 id | 条件 | 扣分 |
| --- | --- | --- | --- |
| 1 | `frequent_rename` | `renameWindowMinutes`(30) 分钟窗口内同名 steamId 改名 ≥ `renameCountThreshold`(3) 次 | 100（且命中即**真封禁**） |
| 2 | `vac_history` | Steam 封禁记录数 `NumberOfVACBans + NumberOfGameBans > 0` | **每条 × 50**（见下） |
| 3 | `too_far_kill` | 有过远击杀（`contextTags` 命中 `TooFar` / `LongShot`） | 50 |
| 4 | `kd_hs_severe` | 击杀 > 10 且 K/D ≥ 10 且爆头率 ≥ 70%（**重度疑似作弊**） | 100 |
| 5 | `kd_hs_suspect` | 击杀 ≥ 15 且 K/D ≥ 12 且爆头率 ≥ 60%（**轻度疑似作弊**） | 50 |
| 6 | `kd_hs_extreme` | 击杀 ≥ 22 且 K/D ≥ 10 且爆头率 ≥ 20%（**刷杀组合**，专抓爆头率不夸张的高 K/D） | 100 |
| 7 | `headshot_rate_high` | 爆头率 ≥ 60% **且**击杀 ≥ 15 | 100 |
| 8 | `kd_high` | 击杀 ≥ 20 且 K/D > 7 **且**爆头率 ≥ 40% | 100 |
| 9 | `kills_high` | 击杀 > 25 **且**爆头率 > 45% **且**K/D ≥ 3.5 | 100 |

### `vac_history`：按条扣分（2026-10 改造）

```
扣分 = (NumberOfVACBans + NumberOfGameBans) × CONFIG.vacBanUnitAmount(50)
```

- **一条 = 1 个 VAC 封禁 或 1 个游戏封禁**。
- `NumberOfGameBans` = Steam 的**游戏封禁**计数（游戏自己 / 反作弊系统封的，例如 CS Overwatch），和 VAC 封禁是两个独立字段。
- 两个数字都来自**同一个** Steam Web API 接口 `ISteamUser/GetPlayerBans`，落库到 `players.vac_ban_count` / `players.game_ban_count`。
- 例：`https://vaclist.net/account/76561198229874952` 这个号是 **4 个游戏封禁 + 1 个 VAC 封禁 = 5 条 × 50 = -250**。
- **VAC 规则白名单**（D1 `settings.vacWhitelist`）：名单内的人**不因封禁记录扣分**（只豁免 `vac_history` 这一条规则，其它规则照常判定）。

> 改造前是「只要有 VAC 就扣 50」（`vacHistoryAmount`），现改为按条计；配置项 `vacHistoryAmount` 已重命名为 `vacBanUnitAmount`。
>
> ⚠️ `vac_history` 只走**业力**，而且**只在满人时**判定。另有**独立的 Steam 风控**（cron `region.ts`、**不受满人限制**）：
> `NumberOfVACBans + NumberOfGameBans >= CONFIG.steamBanMinBans`（默认 2）时**直接永久封禁**。所以
> **单个 VAC 只会 -50 业力（不会直接封）**；**2 条及以上**（2 个 VAC / 2 个游戏封禁 / 1 VAC + 1 游戏封禁）**无条件封禁**。

## Rule 接口

```ts
export interface Rule {
  id: string;      // 规则唯一 id，会写进 karma_events 审计表
  label: string;   // 人类可读名（默认会写进封禁理由）
  banReason?: string; // 可选：命中后写进「封禁理由」的文案；不填则用 `${label}: ${reason}`
  evaluate: (ctx: PlayerContext) => { hit: boolean; amount: number; reason: string };
}
```

**封禁理由怎么拼**（`src/hook/service.ts`）：

```
hits.map(h => h.banReason ?? `${h.label}: ${h.reason}`).join("; ")
```

→ 末尾再由 `rcon.banPlayer()` 统一追加 ` | 申诉请加群`（超长时截断明细但保证后缀完整）。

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