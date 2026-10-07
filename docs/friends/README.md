# Worker 3：好友排查 Worker（friends）

| 项 | 值 |
| --- | --- |
| Worker 名 | `wardogs-anticheat-friends` |
| 入口 | [`src/friends/index.ts`](../../src/friends/index.ts) |
| 页面逻辑 | [`src/friends/page.ts`](../../src/friends/page.ts) |
| 配置 | [`wrangler.friends.jsonc`](../../wrangler.friends.jsonc) |
| 路由 | Route `wardogs.ksroido.art/friends*` → 只接管 `/friends`，其余路径仍走 hook Worker |
| 触发方式 | **只有 HTTP GET**，没有 cron |
| D1 | `wardogs-anticheat`（四个 Worker 共用） |
| 部署 | `npm run deploy:friends` → `wrangler deploy --config wrangler.friends.jsonc`（CI 自动） |

## 为什么单独一个 Worker

`/friends` 每次查询要：拉在线名单 → 逐个查每个部队成员的 Steam 好友列表（`GetFriendList` 只能逐个查，
最多 `friendLookupMaxMembers` 次子请求）。**慢、子请求多**；而 hook Worker 必须「来一条转发立刻处理、绝不能丢」。
拆开后互不抢配额，它也保持单一职责。

> **路由优先级**：hook Worker 挂的是 Custom Domain（整个 `wardogs.ksroido.art`）；本 Worker 挂的是**更具体的 Route**
> `wardogs.ksroido.art/friends*`。Cloudflare 按「更具体的 Route 优先」把 `/friends` 命中本 Worker，其余走 hook。

## 功能

入口 `https://wardogs.ksroido.art/friends`，页面上输入部队 tag（如 `PORN` 或 `[PORN]`）：

1. 拉当前在线玩家，找出名字带该 tag 的**本队成员**；
2. 逐个查这些成员的 **Steam 好友列表**；
3. 找出「**当前也在本局、但名字没有该 tag**」的好友，按**被多少个成员加为好友**（共同好友数）排序，`≥2` 高亮。

共同好友越多 = 越可疑（窥屏 / 报点 / 小号串通）。表格附带每个可疑玩家的 Steam 等级 / 区域 / 资料可见性。

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /friends` | `?token=<ADMIN_TOKEN>` 或 `Bearer ADMIN_TOKEN` | 页面（不带 `tag` 时只显示输入框） |
| `GET /` | 无 | 健康检查 `{"ok":true,"service":"wardogs-anticheat-friends"}` |
| 其它 | — | `404` / 非 GET 返回 `405` |

> tag 匹配支持 `[TAG]` / `【TAG】` / `(TAG)` / `（TAG）` / `<TAG>`，忽略大小写。
> 成员好友列表**私密**的查不到，页面会显示「私密/查不到 N 人」。
> `ADMIN_TOKEN` 未配置时**不鉴权**（仅开发期）；配了之后浏览器用 `?token=<ADMIN_TOKEN>` 打开（表单会自动带上）。

## 所需密钥（`wrangler secret put --config wrangler.friends.jsonc`）

| 名称 | 必需 | 作用 | 缺失后果 |
| --- | --- | --- | --- |
| `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` | ✅ | 登录 Nightwatch，拉**在线玩家名单** | 页面报「拉取当前在线玩家失败」 |
| `STEAM_API_KEY` | ✅ | `GetFriendList` 查好友、`GetPlayerSummaries`/`GetSteamLevel` 查等级/区域 | 页面报「未配置 STEAM_API_KEY」 |
| `ADMIN_TOKEN` | 可选 | 页面鉴权 | 页面公网可访问 |

> 前三个由 CI（`deploy.yml` 的 **Sync friends secrets**）从 GitHub Secrets 自动同步（没配的跳过）；
> `ADMIN_TOKEN` 也一起同步（配了 GitHub Secret 就写）。
> **secret 不跨 Worker 继承**，所以 hook / cron / friends 三个各存一份。

## 排错

| 现象 | 查什么 |
| --- | --- |
| `https://wardogs.ksroido.art/friends` 返回的是 hook 的 JSON 404 | Route 没生效：看 `npx wrangler deployments list --config wrangler.friends.jsonc`；确认 Route `wardogs.ksroido.art/friends*` 在 CF 里、且 zone 是 `ksroido.art` |
| 页面报「未配置 STEAM_API_KEY」 | friends Worker 的 `STEAM_API_KEY` 没设 → 看 CI 的 **Sync friends secrets** 日志 / 手动 `wrangler secret put STEAM_API_KEY --config wrangler.friends.jsonc` |
| 页面报「拉取当前在线玩家失败」 | `NIGHTWATCH_USERNAME/PASSWORD` 是否配、能否登录 |
| 页面 401 | 配了 `ADMIN_TOKEN` → 用 `?token=<ADMIN_TOKEN>` 打开 |
