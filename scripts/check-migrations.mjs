#!/usr/bin/env node
/**
 * 迁移编号检查：确保 migrations/ 里没有重复编号（多 agent 并行时最容易撞车的地方）。
 *
 * 真实事故（2026-10-15/16）：两个 agent 各自建了 0009_*.sql，CI 的 `d1 migrations apply`
 * 编号排序后撞车卡死。这个脚本在 pre-commit 和 CI 的 typecheck job 里都会跑。
 *
 * 规则：
 *  1. 文件名必须是 NNNN_描述.sql；
 *  2. **编号唯一**（历史遗留的重复已列入下方白名单，且必须整组都是白名单文件才算放行）。
 *
 * 注意：**不做「编号连续」检查** —— 迁移只需编号递增、允许跳号（0010 被删过也会留下记录），
 * 强行要求连续会把历史库判成坏库。
 *
 * 用法：node scripts/check-migrations.mjs   （正常退出 0；有问题退出 1 并打印原因）
 */
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// 历史遗留的重复编号文件（2026-10-15 两个 agent 撞车；两者都已应用到线上 d1_migrations，
// 改名会被 wrangler 当成新迁移重放，所以保留原样）。仅当同编号的**所有**文件都在这里时才放行，
// 新加第三个 0009 依然会被拦下。
const LEGACY_DUP_ALLOWLIST = new Set(["0009_feed_events.sql", "0009_match_cash_series.sql"]);

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

const errors = [];
const byNumber = new Map(); // 编号 -> 文件名[]

for (const f of files) {
  const m = f.match(/^(\d{4})_/);
  if (!m) {
    errors.push(`文件名不符合 NNNN_描述.sql 格式: ${f}`);
    continue;
  }
  const n = m[1];
  if (!byNumber.has(n)) byNumber.set(n, []);
  byNumber.get(n).push(f);
}

for (const [n, group] of byNumber) {
  if (group.length <= 1) continue;
  const allLegacy = group.every((f) => LEGACY_DUP_ALLOWLIST.has(f));
  if (allLegacy) {
    console.log(`ℹ 编号 ${n} 的历史遗留重复（已应用到线上，保留）: ${group.join(", ")}`);
    continue;
  }
  errors.push(`编号重复: ${n} → ${group.join(", ")}（把新加的那个改成最大编号 + 1）`);
}

if (errors.length) {
  console.error("✗ migrations/ 编号有问题：");
  for (const e of errors) console.error("  - " + e);
  console.error("\n当前文件：");
  for (const f of files) console.error("    " + f);
  console.error("\n新建迁移 = 现有最大编号 + 1（四位补零）。");
  process.exit(1);
}

const max = [...byNumber.keys()].sort().at(-1) ?? "0000";
console.log(`✓ migrations/ 编号检查通过（${files.length} 个文件，最大 ${max}）`);

