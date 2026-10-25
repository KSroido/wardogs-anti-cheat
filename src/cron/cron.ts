// Cron 入口（每分钟一次）—— 与「击杀转发」拆成**两个独立 Worker**。
//
// 为什么要拆成两个：
//   1. 击杀转发（hook）要求「来一条立刻处理、绝不能丢」，它由 Nightwatch 主动 POST 触发，
//      必须保持轻量、不能被定时任务拖慢；
//   2. 每分钟的轮询（改名检测 / 进服私聊 / 自动平衡 / 区域检查 / 预留位 / 播报）子请求多、
//      耗时长（满人时轻松几百次子请求），和转发混在一起会互相抢配额，一慢就双双超时。
//
// 拆分后：
//   - wardogs-anticheat       （src/index.ts  → wrangler.jsonc）      只收转发 + 后台查询接口，无 cron
//   - wardogs-anticheat-cron  （src/cron.ts   → wrangler.cron.jsonc） 只挂 cron trigger，无任何公开路由
// 两者共用同一套业务模块（config/db/rcon/...）和**同一个 D1 库**。
//
// ⚠️ 本 Worker 是新建的，Cloudflare 的 secret 不会自动继承，需要单独设置这三个：
//     NIGHTWATCH_USERNAME / NIGHTWATCH_PASSWORD / STEAM_API_KEY
// 没配时下面会 fail-safe 直接跳过（宁可不干活，也不要每分钟刷一堆失败请求）。

import * as db from "../shared/db";
import { guardStopped } from "../shared/util";
import { runMinuteJob } from "./jobs";
import type { Env } from "../shared/types";

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // 密钥未配置 → 明确提示并跳过本轮
    if (!env.NIGHTWATCH_USERNAME || !env.NIGHTWATCH_PASSWORD) {
      console.log(
        "[cron] 未配置 NIGHTWATCH_USERNAME/NIGHTWATCH_PASSWORD，跳过本轮。" +
          "请给 Worker wardogs-anticheat-cron 执行：" +
          " wrangler secret put NIGHTWATCH_USERNAME / NIGHTWATCH_PASSWORD / STEAM_API_KEY --config wrangler.cron.jsonc"
      );
      return;
    }

    // 用量守卫刹车：超额后整轮跳过（D1 写/读的大头就在这里）
    const stopped = await guardStopped(env);
    if (stopped) {
      console.log(`[cron] usage guard tripped (${stopped}) — skipping this minute`);
      return;
    }

    try {
      await runMinuteJob(env, ctx);
    } catch (e) {
      const err = e as Error;
      await db.logError(env.DB, "cron", String(err.message ?? err));
      console.log(`[cron] failed: ${err.message ?? err}`);
    }
  }
};
