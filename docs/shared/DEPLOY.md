# 发布流程 / GitHub Actions / 密钥 / D1 迁移

> 🤖 **多 agent / 多人协作的硬规则在 [AGENTS.md](../../AGENTS.md)**（开工前 git status 检查、
> 禁 `git add -A`、迁移编号规则、并行用 worktree）。本文只讲发布与部署本身。

## ⚠️ 铁律（每次改完代码必做，缺一步都不算完成）

```
npm run preflight  →  git commit（明确列文件路径）  →  git pull --rebase --autostash  →  git push
```

**推上 GitHub 后 Actions 自动部署四个 Worker**，不需要手动 `wrangler deploy`。
**不允许只改本地不推 GitHub，也不允许部署了不推 GitHub。**

```powershell
# 0) 开工前：工作区必须是干净的（有脏文件 = 别的 agent/人正在干活，见 AGENTS.md §0）
git status --porcelain

# 1) 提交前预检：迁移编号 + 类型检查（pre-commit 钩子也会自动跑一遍）
npm run preflight

# 2) 提交 —— ⚠️ 明确列出你改的文件，禁止 git add -A（会吞掉别人未提交的工作）
git add src/cron/join.ts docs/shared/DEPLOY.md
git commit -m "简短中文说明这次改了什么"

# 3) 拉远端 + 变基（autostash 会保住工作区里对方未提交的改动）
git pull --rebase --autostash

# 4) 推送 —— 这一步触发自动部署
git push
```

> 仓库装了 git pre-commit 钩子（`npm install` 自动启用，`core.hooksPath=scripts/hooks`）：
> 提交时自动跑迁移编号检查 + 类型检查。应急跳过用 `--no-verify`，但 CI 仍会再查一遍。
> 第一次克隆后记得跑一次 `npm install`（或 `npm run postinstall`）把钩子装上。

## 部署管线（`.github/workflows/deploy.yml`）

推 `main` 后按顺序执行：

| # | Job | 内容 | 失败后果 |
| --- | --- | --- | --- |
| 1 | **Typecheck** | `npm ci` + **迁移编号检查** + `npm run typecheck` | **唯一的总闸**：失败则后面全部不跑，四个 Worker 都保持旧版。编号检查专防「两个 agent 建了同号迁移」（真实事故） |
| 2 | **D1 migrate** | `wrangler d1 migrations list/apply --remote`（幂等，没待执行迁移就是 no-op） | 不部署（避免「代码写了新列但库上没这列」） |
| 3a | **Deploy hook** | `npx wrangler deploy` → `wardogs-anticheat` | 其它三个照常部署 |
| 3b | **Deploy cron** | `npx wrangler deploy --config wrangler.cron.jsonc` → `wardogs-anticheat-cron` | 其它三个照常部署 |
| 3c | **Deploy friends** | `npx wrangler deploy --config wrangler.friends.jsonc` → `wardogs-anticheat-friends` | 其它三个照常部署 |
| 3d | **Deploy switch** | `npx wrangler deploy --config wrangler.switch.jsonc` → `wardogs-anticheat-switch` | 其它三个照常部署 |
| 4a | **Sync cron secrets** | 把 GitHub Secrets 里的 `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` / `STEAM_API_KEY` 写进 **cron Worker**（没配的跳过，**不会用空值覆盖线上**） | cron 可能因缺密钥整轮跳过 |
| 4b | **Sync hook secrets** | 同样把这三个密钥写进 **hook Worker** | hook 的 VAC 规则 / Steam 等级·区域 失效 |
| 4c | **Sync friends secrets** | 同样三个 + `ADMIN_TOKEN` 写进 **friends Worker** | `/friends` 页面报错 / 无鉴权 |
| 4d | **Sync switch secrets** | `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` 写进 **switch Worker** | 换边守卫整轮跳过 |
| 5 | **Verify hook / cron / friends / switch** | hook 健康检查；cron 心跳（`flags.server_full`）；friends 的 `/friends` 可达（200/401）；switch 心跳（`flags.switch_heartbeat`）；最近 15 分钟 `worker_errors` 必须为空 | 部署已生效，但 Action 标红 ⚠️ **需要人工确认**（见「部署后验证」） |

> ⚠️ **switch Worker 的触发**：它自己声明的 cron 在 CF 上**不触发**，改由**主 cron Worker 通过 service binding** 每分钟驱动
> （`wrangler.cron.jsonc` 的 `services` + `src/cron/jobs.ts` 步骤 3.9）。因此 **switch Worker 必须先存在**，`deploy-cron` 的绑定才有目标；
> CI 同一轮两个都会部署（`deploy-switch` / `deploy-cron` 都 `needs: migrate`）。全新账号首次部署若报「service 不存在」，先单独跑一次 `target=switch`。

其他设计点：

- **`paths-ignore: ["**/*.md", "docs/**", ".github/**"]`** —— 纯文档改动不触发部署（省掉一次无意义构建）；只要动了代码文件就一定触发。
- **`concurrency: deploy-<ref> / cancel-in-progress: false`（排队）** —— 多 agent / 多人连推时**按顺序完整部署**，不取消跑到一半的。
  曾用 `cancel-in-progress: true`：连推会掐死在途部署，出现「hook 新版、cron 旧版」的混合版本（2026-10-16 改掉）。
  排队的代价是连推 N 次就跑 N 次全量部署（每次约 2 分钟），按 AGENTS.md 小步提交的节奏完全可接受。
- **用 `npx wrangler`（本地 `node_modules`，CI 里 `npm ci` 装好）而不是 `cloudflare/wrangler-action`** —— 版本和本地一致，避免 action 自带的 wrangler 与本地行为不一致。
- 纯文档改动想手动跑一次全流程 → Actions 页 → `Deploy` → **Run workflow**。

### 手动触发选项（Run workflow）

| 输入 | 取值 | 说明 |
| --- | --- | --- |
| `target` | `both`（默认）/ `hook` / `cron` / `friends` / `switch` | 只部署其中一个 Worker（单独部署时不跑其它 Worker 的密钥同步/验证） |
| `verify` | `true`（默认）/ `false` | 是否跑部署后验证 |

```powershell
$gh = "C:\Program Files\GitHub CLI\gh.exe"
& $gh workflow run deploy.yml --repo KSroido/wardogs-anti-cheat -f target=hook -f verify=false
```

## 看部署结果

```powershell
$gh = "C:\Program Files\GitHub CLI\gh.exe"   # gh 不在 PATH 里，Windows 上用绝对路径

& $gh run list --repo KSroido/wardogs-anti-cheat --limit 5
& $gh run watch --repo KSroido/wardogs-anti-cheat                    # 实时看当前这次
& $gh run view <run-id> --repo KSroido/wardogs-anti-cheat --log-failed   # 只看失败日志
```

## 部署后验证（4 项，逐条确认）

```powershell
# a) cron 心跳：server_full 的 updated_at 应该是 1 分钟内
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT key, value, updated_at FROM flags WHERE key IN ('server_full','current_match')"

# b) 异常日志：必须是 0
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS errs FROM worker_errors WHERE datetime(at) >= datetime('now','-1 day')"

# c) hook 健康
Invoke-RestMethod https://wardogs.ksroido.art/      # 应返回 ok:true

# d) 若改了规则阈值：用真实统计模拟命中人数，确认没有异常大规模误伤
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS rows_now, SUM(CASE WHEN <新阈值条件> THEN 1 ELSE 0 END) AS hit_<规则名> FROM player_stats"
```

| 检查项 | 通过标准 |
| --- | --- |
| 类型检查 | `npx tsc --noEmit` 无输出 |
| Action | `gh run list` 最新一次是 `success` |
| cron 心跳 | `flags.server_full.updated_at` 在 1 分钟内（连续两次查都是新值） |
| hook 健康 | `GET /` 返回 `{"ok":true,...}` |
| 异常日志 | `worker_errors` 最近 15 分钟为 0 条 |
| 规则影响 | 模拟命中人数在可接受范围（**改阈值后必做**） |

## 本地手动部署（仅在 CI 挂了 / 应急时用）

```powershell
$env:CLOUDFLARE_API_TOKEN = "<从密码管理器取，不要写进文档>"
$env:CLOUDFLARE_ACCOUNT_ID = "<同上>"
$env:WRANGLER_SEND_METRICS = "false"
npx wrangler deploy                                   # hook
npx wrangler deploy --config wrangler.cron.jsonc      # cron
```

> 不带 token 在非交互环境会报 `In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN`。

## D1 数据库

| 项 | 值 |
| --- | --- |
| 库名 | `wardogs-anticheat` |
| database_id | `331c182d-9de0-46c0-9c23-72d08e2e0413` |
| 绑定名 | `DB`（四个 Worker 都叫 `DB`） |

### 建表 / 迁移

- `schema.sql` 是**全量建表**（`CREATE TABLE IF NOT EXISTS`），`npm run db:init` 幂等、**不会清数据**。
- **加列**必须走 `migrations/` 目录 + wrangler 的迁移机制（SQLite 不支持 `ADD COLUMN IF NOT EXISTS`，
  靠 D1 的 `d1_migrations` 表保证只执行一次）。
- ⚠️ **迁移编号规则**：新文件编号 = `migrations/` 里现有最大编号 + 1（四位补零）。
  两个 agent 同时建同号迁移会卡死 CI —— `npm run check:migrations` / pre-commit 钩子 / CI typecheck
  三层都会拦（真实事故 2026-10-15）。

```bash
npm run check:migrations  # 查编号重复/跳号（pre-commit 和 CI 也会自动查）
npm run db:migrate        # 应用所有待执行迁移（线上）
npm run db:migrate:list   # 看哪些已应用 / 哪些待应用
```

新增迁移：

```bash
npx wrangler d1 migrations create wardogs-anticheat 描述一下这次改了什么
# → 在 migrations/ 下生成 000X_描述.sql，编辑内容后 commit 即可
# 推上 main 时 CI 的 "D1 migrate" job 会自动先应用再部署
```

> ⚠️ **CI 会自动执行迁移**（`migrations apply` 幂等）。所以「加了迁移文件就一定要推」——
> 否则线上代码引用了不存在的列，运行时直接报 `no such column`。
> ⚠️ **不要用 `npm run db:reset`**（会清空所有真实数据），除非确定要推倒重来。日常改表一律用迁移。

## 密钥管理

### 1) 仓库需要的 GitHub Secrets（只给 CI 用，不入库）

| Secret 名 | 用途 | 必需 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token（需 Workers Scripts + D1 权限） | ✅ |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID | ✅ |
| `NIGHTWATCH_USERNAME` | 转发给 **cron Worker** 用 | ✅ |
| `NIGHTWATCH_PASSWORD` | 转发给 **cron Worker** 用 | ✅ |
| `STEAM_API_KEY` | 转发给 **cron Worker** 用（区域检查） | 建议 |

```powershell
$gh = "C:\Program Files\GitHub CLI\gh.exe"
& $gh secret list --repo KSroido/wardogs-anti-cheat                      # 看有哪些（只有名字）
& $gh secret set CLOUDFLARE_API_TOKEN --repo KSroido/wardogs-anti-cheat  # 交互输入，不落到命令历史
```

> `values` 不进 git，只进 Cloudflare 的 Worker secret 存储。

### 2) Worker 运行时密钥（`wrangler secret put`，**不跨 Worker 继承**）

⚠️ **Cloudflare 的 secret 是每个 Worker 独立的。** hook / cron / friends / switch 必须**各设一遍**。

| 名称 | hook | cron | friends | switch | 作用 |
| --- | --- | --- | --- | --- | --- |
| `FORWARD_TOKEN` | ✅ 手动设一次 | — | — | — | 校验 Nightwatch 转发（`Authorization: Bearer`） |
| `NIGHTWATCH_USERNAME` | ✅ **CI 自动同步** | ✅ **CI 自动同步** | ✅ **CI 自动同步** | ✅ **CI 自动同步** | Nightwatch 工作台登录（封禁/公告/换队/预留位/拉在线名单/换边日志） |
| `NIGHTWATCH_PASSWORD` | ✅ **CI 自动同步** | ✅ **CI 自动同步** | ✅ **CI 自动同步** | ✅ **CI 自动同步** | 同上 |
| `STEAM_API_KEY` | ✅ **CI 自动同步** | ✅ **CI 自动同步** | ✅ **CI 自动同步** | — | Steam 查询：VAC（hook）+ 区域/等级（hook+cron）+ 好友列表（friends） |
| `ADMIN_TOKEN` | 可选 | — | 可选（**CI 同步**） | — | 后台查询接口 / `/friends` 鉴权（不配则开放） |
| `NOTIFY_WEBHOOK` | 可选 | — | — | — | 封禁通知 webhook |

```bash
# hook Worker（加 --config wrangler.cron.jsonc 就是在 cron Worker 上设）
npx wrangler secret put FORWARD_TOKEN
npx wrangler secret list      # 只显示名字，不显示值
npx wrangler secret delete <NAME>
```

> `wrangler deploy` **不会删除**已存在的 secret，所以 CI 反复部署不影响它们。
> `src/cron/cron.ts` 在 `NIGHTWATCH_USERNAME/PASSWORD` 缺失时会 **fail-safe 跳过整轮**并打日志
> （不会每分钟刷一堆失败请求），看到这条日志就去补密钥。

本地参考值在 `.env`（已被 gitignore）；`.env.example` 是模板（已提交）。

## 回滚

代码回滚 = Git 回滚（最稳，5 秒生效）：

```powershell
git log --oneline -10                              # 找到要回退到的 commit
git revert <bad-commit>                            # 推荐：产生新提交，历史干净
# 或紧急时：
git reset --hard <good-commit> && git push --force  # ⚠️ 会推给别人，只有独占分支才用
```

D1 回滚：**没有自动 down 迁移**。迁移出问题时手工写一条补偿迁移：

```bash
npx wrangler d1 migrations create wardogs-anticheat revert_xxx
# 编辑成反向 SQL 后 commit
```

## 常见 CI 故障

| 报错 | 原因 / 处理 |
| --- | --- |
| `In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN` | CI 没传 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` → 检查 Secrets |
| `Could not read file ... wrangler.jsonc` | workflow 里少了 `actions/checkout@v4` |
| Typecheck 红了 | 本地 `npx tsc --noEmit` 也要红 → 先本地修好 |
| `no such column: xxx` 出现在 `worker_errors` | 迁移没应用 → `npm run db:migrate` |
| Verify: cron 心跳超时 | 看 cron 日志：`npx wrangler tail --config wrangler.cron.jsonc`；多半是密钥没同步或 NW 登录失败 |
| Deploy 卡住不动 | 有新提交时 `cancel-in-progress` 会自动取消旧任务（黄色/灰色属正常） |
| Windows 上 `gh` 找不到 | 用绝对路径 `"C:\Program Files\GitHub CLI\gh.exe"`，先 `gh auth login` |
| PowerShell 里 `--jq` 报错 | 改用 `--json ... \| ConvertFrom-Json`（PowerShell 对 jq 输出处理不可靠） |