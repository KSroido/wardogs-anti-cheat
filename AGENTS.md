# AGENTS.md —— AI Agent / 多人维护硬规则

> 本仓库经常由**多个 AI agent 并行维护**（人也在）。这份文件是硬性规则，目的是让多 agent 互不踩踏。
> 违反这些规则的真实事故（2026-10-15/16）：未提交的半成品被另一个 agent stash 掉、两个 agent 同时建了
> `0009_*` 迁移把 CI 卡死、改到一半的文件被对方回滚。

## 0. 开工前（每次会话必做）

```powershell
git status --porcelain   # 输出必须为空！有脏文件 = 别的 agent/人正在这个目录干活
git pull --rebase --autostash
```

- **`git status` 不干净就停手**。那些不是你的改动：**绝不** commit / stash / reset / checkout 掉。
- **两个 agent 共用一个工作目录是禁忌**。要并行，先开自己的 worktree（见 §5）或完整 clone。
- 直接在 `main` 上小步提交即可，本仓库不要求功能分支（要开也行，合并责任自负）。

## 1. 改动的硬规则

- **`git add` 只加你改的文件，明确列路径**。`git add -A` / `git add .` 会把别人未提交的工作一起
  吞进你的提交 —— **头号禁忌**。
- **绝不把明文密钥写进仓库**：密码 / token / API key / 私钥一律走**仓库外的本地文件**
  `D:\wardogs-ops\.env.local`（本地部署脚本读它）或 `wrangler secret put`。
  `npm run check:secrets`（pre-commit 钩子 + preflight 也会跑）会拦下来；
  2026-10-16 就发生过 `docs/rcon.md` 里写着游戏服 RCON 明文密码的事故。
- 改完**立刻** `npm run preflight` → commit → push → **本地跑一次部署脚本**（见 §2）。不要攒：
  共享目录里未提交的改动随时会丢。
- push 被拒 = 别人先推了 → `git pull --rebase --autostash` 再推（autostash 会保住工作区里
  对方未提交的改动）。
- **绝不 force push**，绝不改写已推送的历史（回滚用 `git revert`，见 DEPLOY.md）。
- 提交信息沿用惯例：`feat(scope)/fix(scope)/docs/chore: 中文一句话`。
- 发现自己的改动消失了？先 `git stash list` 找（可能被 stash 了），再 `git reflog`，别闷头重做。

## 2. 部署（本地脚本；GitHub Actions **已禁用**）

> **2026-10-18 起 GitHub Actions 已禁用**（省额度：Actions 只算仓库 owner 的额度）。
> 原来 CI 干的活全部搬到仓库外的本地脚本 **`D:\wardogs-ops\wardogs-ops.mjs`**。
> **`git push` 现在只推代码，不触发任何部署。**

- **部署 = push 之后在本地跑一次脚本**（缺这一步不算改完）：
  ```powershell
  cd D:\wardogs-ops
  node wardogs-ops.mjs deploy                 # 两个仓库全量
  node wardogs-ops.mjs deploy --repo qqbot    # 只部署 qqbot
  ```
  流程固定为：`preflight`（迁移编号 + 明文凭据扫描 + 类型检查，**唯一的总闸**）
  → D1 迁移 → 四个 Worker **顺序**部署 → secret 同步 → 部署后验证。
- **先迁移再部署**（避免「代码引用了还没建的列」）；顺序部署保证不会出现四个 Worker 版本不一致。
- **secret 从 `D:\wardogs-ops\.env.local` 读**（仓库外，不在任何 git 里）。**留空的项自动跳过，
  不会用空值覆盖线上已有的 Worker secret**。
- **打包**（只出产物、不部署、不需要 CF 凭据）：`node wardogs-ops.mjs package`，
  产物在 `D:\wardogs-ops\dist\<仓库>\<worker>\`（故意不落进 git 仓库里）。
- 本地部署需要 CF 凭据：`D:\wardogs-ops\.env.local` 里的 `CLOUDFLARE_API_TOKEN`，
  或本机跑过一次 `npx wrangler login`。
- 想临时恢复 Actions：`gh api -X PUT repos/KSroido/<repo>/actions/permissions -F enabled=true`。
  （`.github/workflows/` 里的工作流文件保留着，重新开启即可继续用。）

## 3. D1 迁移（最容易撞车的地方）

- **新迁移编号 = `migrations/` 里现有最大编号 + 1**。两个 agent 同时建 `0009_*` 是真实事故，
  部署脚本的 preflight 会直接拦下。
- 不确定就跑 `npm run check:migrations`（pre-commit 钩子、preflight、部署脚本都会自动查）。
- 迁移必须幂等（`CREATE TABLE IF NOT EXISTS` / 改列前想清楚会重放吗）；DDL **只进** `migrations/`，
  不要手工对线上库执行。
- **永远不要跑 `npm run db:reset`**（清空全部真实数据）。
- 改了 `schema.sql` 记得同步加迁移（部署脚本先 migrate 后 deploy，两边不一致 = 线上报 `no such column`）。

## 4. 查远程 D1（本地脚本，Actions 禁用后 `Query D1` workflow 已停）

```powershell
cd D:\wardogs-ops
node wardogs-ops.mjs query "SELECT COUNT(*) c FROM kills"
```

前提：`D:\wardogs-ops\.env.local` 里填了 `CLOUDFLARE_API_TOKEN`（或本机 `npx wrangler login` 过）。
脚本**只读**：带 `insert/update/delete/drop/alter/replace` 的 SQL 会被直接拒绝。
本地 `npx wrangler d1 execute --remote` 在非交互环境报「没有 token」时，就是凭据没配。

真实踩过的坑（仍然适用）：
- SQL 里**别用双引号**（`LIKE '%"type":"x"%'` 会报 `incomplete input: SQLITE_ERROR`），用单引号 +
  `json_extract` 改写；
- 时间过滤**两边都要过 `datetime()`**：`WHERE datetime(at) >= datetime('now','-1 hour')`。
  `at` 是带 `T` 的 ISO 串，只归一化一边 = 纯字符串比较 = 全表误判；
- 多条语句用 `;` 分隔可以一次发（返回多个 results 数组）；
- 只跑只读 SQL。写操作走 `migrations/`（部署脚本自动应用）或专门维护流程。

## 5. 真要并行干活：开 worktree

```powershell
git worktree add ../wardogs-<task> -b <task>   # 独立目录 + 独立分支，物理隔离
# ……在 worktree 里正常开发、commit、push
git worktree remove ../wardogs-<task>          # 用完删掉
```

OpenCode 里也可以直接用内置的 worktree 工具。同一目录两个 agent = 迟早互踩（§0 的事故就是这么来的）。

## 6. 已知深坑速查（改相关代码前先看）

| 坑 | 规则 |
| --- | --- |
| D1 单语句绑定参数上限 ~100 | 多行 INSERT 必须分块（`db.ts` 已有 `SQL_IN_CHUNK` 等 helper），别调大批量 |
| `at` 列是带 `T` 的 ISO 串 | 时间过滤两边都过 `datetime()`，否则历史行全被当成新行 |
| whisper 上限 256 字符 | 超长走 `rcon.whisper()` 自动分条，别自己拼 fetch |
| NW 熔断 | 429 / `auth_locked_out` 有自动退避；`breaker(...) tripped` 是预期行为，别加重试火上浇油 |
| 「读 flag → 判断 → 写 flag」 | 定时任务必须用 `db.claimOrInit` 原子抢锁（cron 会重叠），见 MECHANISMS.md |
| 同图多局共用 matchId | 「每局」语义一律用 `flags.match_epoch` 分桶，别用 matchId |
| `git add -A` | 禁止。明确列路径 |
| 明文密钥入库 | 禁止。密码/token 放仓库外的 `D:\wardogs-ops\.env.local`（或 `wrangler secret put`）；`npm run check:secrets` 会拦 |
| `npm run db:reset` | 禁止（清空真实数据） |

更多机制见 [docs/shared/MECHANISMS.md](docs/shared/MECHANISMS.md)，日常运维见
[docs/shared/OPERATIONS.md](docs/shared/OPERATIONS.md)，发布流程见 [docs/shared/DEPLOY.md](docs/shared/DEPLOY.md)。
