// Worker 4：换边守卫（`wardogs-anticheat-switch`）—— 独立于 hook / cron / friends 的第四个 Worker。
//
// 职责：每分钟拉 Nightwatch `server-log` 的 `switch` 事件，检测**玩家自己换边**，
//       自动 `changeFaction` 换回 `previousFaction` 并私聊提示（默认「禁止换边」）。
//
// 为什么单独一个 Worker：
//   - 换回要用 Nightwatch 的 server-log + 改阵营接口，和主 cron 的活（满人时几百子请求）分开，
//     避免被拖慢；它也只需要「每分钟一次」这一件事，职责单一；
//   - 换边秒级做不到（Cloudflare cron 最小 1 分钟），但独立 Worker 能保证这一件事优先、稳定地跑。
//
// 没有任何公开路由。密钥：`NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD`。

import * as db from "../shared/db";
import type { Env } from "../shared/types";
import { switchGuard } from "./guard";

/** 心跳 flag：每轮（无论功能开关/密钥是否就绪）都写，CI 的 Verify switch 用它确认这个 Worker 在跑 */
const HEARTBEAT_KEY = "switch_heartbeat";

export default {
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // 心跳放最前面：证明「cron 确实触发了」，与 NW 密钥是否配好无关
    try {
      await db.setFlag(env.DB, HEARTBEAT_KEY, String(Date.now()));
    } catch (e) {
      console.log(`[switch] heartbeat failed: ${String((e as Error).message ?? e)}`);
    }

    // 密钥未配置 → 明确提示并跳过本轮（不每分钟刷失败请求）
    if (!env.NIGHTWATCH_USERNAME || !env.NIGHTWATCH_PASSWORD) {
      console.log(
        "[switch] 未配置 NIGHTWATCH_USERNAME/NIGHTWATCH_PASSWORD，跳过本轮。" +
          "请给 Worker wardogs-anticheat-switch 执行：" +
          " wrangler secret put NIGHTWATCH_USERNAME / NIGHTWATCH_PASSWORD --config wrangler.switch.jsonc"
      );
      return;
    }

    try {
      await switchGuard(env);
    } catch (e) {
      const err = e as Error;
      await db.logError(env.DB, "switch", String(err.message ?? err));
      console.log(`[switch] failed: ${err.message ?? err}`);
    }
  }
};
