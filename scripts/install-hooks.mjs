#!/usr/bin/env node
/**
 * 把 scripts/hooks 装成 git hooks（`core.hooksPath = scripts/hooks`）。
 * 由 postinstall 自动跑；失败不阻断 install（比如 CI 里没有 .git）。
 *
 * 钩子内容见 scripts/hooks/pre-commit：迁移编号检查 + 类型检查。
 */
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
try {
  if (!existsSync(join(root, ".git"))) {
    // CI / 打包环境没有 .git，跳过（不阻断 npm install）
    process.exit(0);
  }
  execSync("git config core.hooksPath scripts/hooks", { cwd: root, stdio: "pipe" });
  // Windows 上 git 会按 shebang 找 sh 执行，不需要 chmod；保险起见对类 Unix 系统设置可执行位
  if (process.platform !== "win32") {
    try {
      execSync("chmod +x scripts/hooks/pre-commit", { cwd: root, stdio: "pipe" });
    } catch {
      /* 没有 chmod 就算了 */
    }
  }
  console.log("[setup] git hooks 已启用（core.hooksPath=scripts/hooks）");
} catch (e) {
  // 安装失败不阻断 npm install（钩子只是保险，CI 才是最后一道闸）
  console.log("[setup] git hooks 未启用：" + (e instanceof Error ? e.message : String(e)));
}
