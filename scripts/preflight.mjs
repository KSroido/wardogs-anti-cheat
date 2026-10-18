#!/usr/bin/env node
/**
 * 提交前一键预检（`npm run preflight`）：
 *   1. migrations/ 编号检查（防多 agent 撞车，见 scripts/check-migrations.mjs）
 *   2. TypeScript 类型检查（和原来的 CI typecheck 一致）
 *
 * 通过 = 可以放心 commit/push。任何一步失败都直接退出 1。
 * 建议每次改完就跑（AGENTS.md §1）：共享目录里未提交的改动随时会被别的 agent 影响。
 *
 * 直接调 node + 本地 tsc 入口（不经过 shell），跨平台且没有 shell 转义问题。
 */
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
let failed = false;

function run(label, script, args) {
  console.log(`\n==> ${label}`);
  const r = spawnSync(node, [script, ...args], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`✗ ${label} 失败`);
    failed = true;
  }
}

run("迁移编号检查", join(root, "scripts", "check-migrations.mjs"), []);
run("明文凭据检查", join(root, "scripts", "check-secrets.mjs"), []);
run("TypeScript 类型检查", join(root, "node_modules", "typescript", "bin", "tsc"), ["--noEmit"]);

if (failed) {
  console.error("\n✗ preflight 未通过 —— 先修好再提交（这是唯一的闸门，Actions 已禁用，没人替你挡）");
  process.exit(1);
}
console.log("\n✓ preflight 全部通过，可以 commit → push（push 不再触发部署，记得在 D:\\wardogs-ops 跑 node wardogs-ops.mjs deploy）");
