# 发布流程 / 本地部署 / 密钥 / D1 迁移

> 🤖 **多 agent / 多人协作的硬规则在 [AGENTS.md](../../AGENTS.md)**（开工前 git status 检查、
> 禁 `git add -A`、迁移编号规则、并行用 worktree）。本文只讲发布与部署本身。

## ⚠️ 铁律（每次改完代码必做，缺一步都不算完成）

```
npm run preflight  →  git commit（明确列文件路径）  →  git pull --rebase --autostash  →  git push
                   →  cd D:\wardogs-ops;  node wardogs-ops.mjs deploy
```

**GitHub Actions 已于 2026-10-18 禁用**（省额度；Actions 只算仓库 owner 的额度），
`git push` 现在**只推代码、不触发部署**。部署改由仓库外的本地脚本
`D:\wardogs-ops\wardogs-ops.mjs` 完成 —— 原来 CI 的每一步都在里面。
**不允许只改本地不推 GitHub，也不允许推了不在本地部署。**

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

# 4) 推送（只推代码，不触发部署；部署要在本地另跑脚本，见下一节）
git push
```

> 仓库装了 git pre-commit 钩子（`npm install` 自动启用，`core.hooksPath=scripts/hooks`）：
> 提交时自动跑迁移编号检查 + 类型检查。应急跳过用 `--no-verify`，但 `npm run preflight`
> （部署脚本的第一步）仍会再查一遍。
> 第一次克隆后记得跑一次 `npm install`（或 `npm run postinstall`）把钩子装上。

## 部署管线（本地脚本 `D:\wardogs-ops\wardogs-ops.mjs`）

`node wardogs-ops.mjs deploy` 按顺序执行（就是原来 Actions 干的那套）：

| # | 步骤 | 内容 | 失败后果 |
| --- | --- | --- | --- |
| 1 | **preflight** | `npm run preflight` = **迁移编号检查** + 明文凭据扫描 + `tsc --noEmit` | **唯一的总闸**：不过就停，四个 Worker 都保持旧版。编号检查专防「两个 agent 建了同号迁移」（真实事故） |
| 2 | **D1 migrate** | `wrangler d1 migrations list/apply --remote`（幂等，没待执行迁移就是 no-op） | 不部署（避免「代码写了新列但库上没这列」） |
| 3a | **Deploy hook** | `npx wrangler deploy` → `wardogs-anticheat` | 后面几个照常部署（脚本按顺序跑） |
| 3b | **Deploy cron** | `npx wrangler deploy --config wrangler.cron.jsonc` → `wardogs-anticheat-cron` | 同上 |
| 3c | **Deploy friends** | `npx wrangler deploy --config wrangler.friends.jsonc` → `wardogs-anticheat-friends` | 同上 |
| 3d | **Deploy switch** | `npx wrangler deploy --config wrangler.switch.jsonc` → `wardogs-anticheat-switch` | 同上 |
| 4 | **Sync secrets** | 把 `.env.local` 里的 `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` / `STEAM_API_KEY` / `RCON_PASSWORD` / `ADMIN_TOKEN` 写进**对应** Worker（hook/cron 四项；friends 五项；switch 三项）。**留空的项跳过，不会用空值覆盖线上** | 该 Worker 可能因缺密钥整轮跳过 |
| 5 | **Verify** | hook 健康检查；cron 心跳（`flags.server_full`）；friends 的 `/friends` 可达；switch 心跳（`flags.switch_heartbeat`）；最近 15 分钟 `worker_errors` | 部署已生效，但**需要人工看输出确认**（见「部署后验证」） |

> ⚠️ **switch Worker 的触发**：它自己声明的 cron 在 CF 上**不触发**，改由**主 cron Worker 通过 service binding** 每分钟驱动
> （`wrangler.cron.jsonc` 的 `services` + `src/cron/jobs.ts` 步骤 3.9）。因此 **switch Worker 必须先存在**，`deploy-cron` 的绑定才有目标；
> 本地脚本一轮里两个都会部署（顺序部署，cron 在 switch 之后）。全新账号首次部署若报「service 不存在」，先把 switch 单独部署一次再跑全量。

其他设计点：

- **只需要 `CLOUDFLARE_API_TOKEN`**（或本机 `npx wrangler login` 过）：脚本读仓库外的
  `D:\wardogs-ops\.env.local`，密钥不进 git、也不经过任何第三方。
- **顺序部署**取代了原来的「四个 job 并行 + `concurrency` 排队」——本地串行跑，天然不会出现
  「hook 新版、cron 旧版」的混合版本（2026-10-16 曾因 `cancel-in-progress: true` 出过这个事故）。
- **先迁移后部署**的顺序和原来一致（`migrations apply` 幂等）。
- **用 `npx wrangler`（仓库 `node_modules` 里锁定的那份）**，不用 `cloudflare/wrangler-action`，版本一致。
- 纯文档改动现在没有 `paths-ignore` 帮忙省构建了 —— 但也无所谓，反正就是本地一条命令。

### 脚本参数

| 参数 | 说明 |
| --- | --- |
| `--repo anticheat\|qqbot\|all` | 只处理某个仓库（默认 `all`） |
| `--no-secrets` | 跳过 secret 同步 |
| `--no-verify` | 跳过部署后验证 |
| `--fresh` | 先 `npm ci` 重装依赖 |

```powershell
cd D:\wardogs-ops
node wardogs-ops.mjs deploy --repo anticheat        # 只部署反作弊四个 Worker
node wardogs-ops.mjs deploy --repo qqbot            # 只部署 qqbot
node wardogs-ops.mjs package                        # 只打包（产物 → D:\wardogs-ops\dist\<仓库>\<worker>\）
node wardogs-ops.mjs verify                         # 只跑部署后验证
node wardogs-ops.mjs query "SELECT COUNT(*) c FROM kills"    # 只读查线上 D1
```

> 想临时恢复 Actions（工作流文件都还在）：仓库 Settings → Actions → General → Allow all actions，
> 或 `gh api -X PUT repos/KSroido/wardogs-anti-cheat/actions/permissions -F enabled=true`。

## 看部署结果

部署脚本会把每一步的原样输出打出来，**最后是验证**：没出现 `✗`、最后打印「全部完成」就是成功。

```powershell
cd D:\wardogs-ops
node wardogs-ops.mjs verify      # 单独重跑验证（健康检查 + 心跳 + 最近 worker_errors）
node wardogs-ops.mjs query "SELECT key, value, updated_at FROM flags WHERE key IN ('server_full','switch_heartbeat','current_match')"

# gh 不在 PATH 里，Windows 上用绝对路径；现在只看 Actions 禁用前的历史记录
& "C:\Program Files\GitHub CLI\gh.exe" run list --repo KSroido/wardogs-anti-cheat --limit 5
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
| 部署脚本 | 最后打印「全部完成」，中间没有 `✗` |
| cron 心跳 | `flags.server_full.updated_at` 在 1 分钟内（连续两次查都是新值） |
| hook 健康 | `GET /` 返回 `{"ok":true,...}` |
| 异常日志 | `worker_errors` 最近 15 分钟为 0 条 |
| 规则影响 | 模拟命中人数在可接受范围（**改阈值后必做**） |

## 只部署一个 Worker（应急手搓）

```powershell
$env:CLOUDFLARE_API_TOKEN = "<从 D:\wardogs-ops\.env.local 取，不要写进文档>"
$env:WRANGLER_SEND_METRICS = "false"
npx wrangler deploy --config wrangler.switch.jsonc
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
  两个 agent 同时建同号迁移会卡死部署 —— pre-commit 钩子 / `npm run check:migrations` /
  部署脚本的 preflight 三层都会拦（真实事故 2026-10-15）。

```bash
npm run check:migrations  # 查编号重复/跳号（pre-commit 和部署脚本 preflight 也会自动查）
npm run db:migrate        # 应用所有待执行迁移（线上）
npm run db:migrate:list   # 看哪些已应用 / 哪些待应用
```

新增迁移：

```bash
npx wrangler d1 migrations create wardogs-anticheat 描述一下这次改了什么
# → 在 migrations/ 下生成 000X_描述.sql，编辑内容后 commit 即可
# 之后跑 node wardogs-ops.mjs deploy，脚本会先应用迁移再部署 Worker
```

> ⚠️ **迁移由部署脚本自动执行**（`migrations apply` 幂等，跑在部署 Worker 之前）。所以「加了迁移文件就
> 一定要推 + 部署」—— 否则线上代码引用了不存在的列，运行时直接报 `no such column`。
> ⚠️ **不要用 `npm run db:reset`**（会清空所有真实数据），除非确定要推倒重来。日常改表一律用迁移。

## 密钥管理

### 1) 本地部署凭据（`D:\wardogs-ops\.env.local`，**不在任何 git 仓库里**）

GitHub Actions 禁用后不再需要 GitHub Secrets（仓库里那些还留着，万一要恢复 Actions 用得上）。

| 变量名 | 用途 | 必需 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token（需 Workers Scripts + D1 权限） | ✅（或本机 `npx wrangler login`） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID | 可选（只有一个账号时 wrangler 自己认） |
| `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` | 同步给 hook / cron / friends / switch 四个 Worker | ✅ |
| `STEAM_API_KEY` | 同步给 hook / cron / friends（VAC / 区域 / 等级 / 好友列表） | 建议 |
| `RCON_PASSWORD` | 同步给四个 Worker。⚠️ **anticheat 的代码目前不读它**（踢人/封禁/公告/预留位全走 Nightwatch 面板 API，见 `src/shared/rcon.ts` 开头）；留着是为了以后直连游戏服 RCON。真正在用它是 **qqbot** 仓库 | 可选 |
| `ADMIN_TOKEN` | 同步给 friends Worker（`/friends`、`/dashboard/api` 鉴权） | 可选 |
| `QQ_APP_ID` / `QQ_APP_SECRET` / `QQ_GROUP_OPENID` | 同步给 qqbot Worker | qqbot 部署时 |

> 部署脚本里**留空的变量会被跳过**（打印 `!` 提示），**不会用空值覆盖线上已有的 Worker secret**。
> 要轮换某个密钥：填进 `.env.local` → 跑一次 `node wardogs-ops.mjs deploy`（只用 `--repo` 指定也行）。

### 2) Worker 运行时密钥（`wrangler secret put`，**不跨 Worker 继承**）

⚠️ **Cloudflare 的 secret 是每个 Worker 独立的。** hook / cron / friends / switch 必须**各设一遍**。

| 名称 | hook | cron | friends | switch | 作用 |
| --- | --- | --- | --- | --- | --- |
| `FORWARD_TOKEN` | ✅ 手动设一次 | — | — | — | 校验 Nightwatch 转发（`Authorization: Bearer`） |
| `NIGHTWATCH_USERNAME` | ✅ **部署脚本同步** | ✅ **部署脚本同步** | ✅ **部署脚本同步** | ✅ **部署脚本同步** | Nightwatch 工作台登录（封禁/公告/换队/预留位/拉在线名单/换边日志） |
| `NIGHTWATCH_PASSWORD` | ✅ **部署脚本同步** | ✅ **部署脚本同步** | ✅ **部署脚本同步** | ✅ **部署脚本同步** | 同上 |
| `STEAM_API_KEY` | ✅ **部署脚本同步** | ✅ **部署脚本同步** | ✅ **部署脚本同步** | — | Steam 查询：VAC（hook）+ 区域/等级（hook+cron）+ 好友列表（friends） |
| `ADMIN_TOKEN` | 可选 | — | 可选（**部署脚本同步**） | — | 后台查询接口 / `/friends` 鉴权（不配则开放） |
| `NOTIFY_WEBHOOK` | 可选 | — | — | — | 封禁通知 webhook |

```bash
# hook Worker（加 --config wrangler.cron.jsonc 就是在 cron Worker 上设）
npx wrangler secret put FORWARD_TOKEN
npx wrangler secret list      # 只显示名字，不显示值
npx wrangler secret delete <NAME>
```

> `wrangler deploy` **不会删除**已存在的 secret，所以脚本反复部署不影响它们。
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

## 常见故障

| 报错 | 原因 / 处理 |
| --- | --- |
| `In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN` | 没配凭据 → 把 `CLOUDFLARE_API_TOKEN` 填进 `D:\wardogs-ops\.env.local`，或先 `npx wrangler login` |
| `Could not read file ... wrangler.jsonc` | 命令的执行目录错了 → 脚本会自动 `cd` 到对应仓库；手搓时要先 `cd D:\wardogs-anti-cheat` |
| `✗ preflight 失败` | 类型检查 / 迁移编号 / 明文密钥没过 → 看上面打印的原因，修好再部署（不会往下走） |
| Typecheck 红了 | `npx tsc --noEmit` 看具体错误 → 先本地修好 |
| `no such column: xxx` 出现在 `worker_errors` | 迁移没应用 → `node wardogs-ops.mjs deploy`（会先跑迁移）或仓库内 `npm run db:migrate` |
| Verify: cron 心跳超时 | 看 cron 日志：`npx wrangler tail --config wrangler.cron.jsonc`；多半是密钥没同步或 NW 登录失败 |
| `! ... 未在 .env.local 里配置 → 跳过` | 正常提示：该密钥本地没值，线上已有值不受影响 |
| 部署报 `Authentication error` / 401 | CF token 过期或权限不足（要 Workers Scripts:Edit + D1:Edit） |
| Windows 上 `gh` 找不到 | 用绝对路径 `"C:\Program Files\GitHub CLI\gh.exe"`，先 `gh auth login` |
| PowerShell 里 `--jq` 报错 | 改用 `--json ... \| ConvertFrom-Json`（PowerShell 对 jq 输出处理不可靠） |