#!/usr/bin/env node
/**
 * 明文凭据检查（防复发）：在**已跟踪文件**里找高置信度的密钥/密码字面量。
 *
 * 背景：2026-10-16 审计发现 `docs/rcon.md` 里写着游戏服 RCON 明文密码（工作区 + git 历史各一份）。
 * 这个脚本在 pre-commit 和 CI 的 typecheck job 里跑，专门拦「往仓库里写明文密钥」。
 *
 * 设计原则：**只报高置信度**的东西（宁可漏报，也不要天天误报把钩子逼成 --no-verify）：
 *   1. PEM 私钥块
 *   2. `Password=<字面量>` / `密码=...`（ini/配置风格，且值不是 <占位> / ${VAR} / 空）
 *   3. `Authorization: Bearer <字面量>`（值不是 $VAR / <占位>）
 *   4. 32+ 长度、无分隔符的随机串（hex / base64 形状）—— 长 token 会命中
 *   5. 常见供应商前缀：ghp_ / github_pat_ / sk- / AKIA / xox[baprs]- / nw_ / tca3_ / brz_
 *
 * 误报怎么办：给那一行加 `// secretscan-ignore` 或 `# secretscan-ignore`。
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ALLOW_MARKER = "secretscan-ignore";

/** 跳过这些文件类型（二进制 / 锁文件 / 图片等） */
const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz|map|lock)$/i;
/** 跳过这些路径 / 文件（依赖目录、锁文件、生成物） */
const SKIP_PATH = /(^|\/)(node_modules|\.git|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)(\/|$)/;

const rules = [
  {
    name: "PEM 私钥",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/
  },
  {
    name: "配置里的明文密码",
    // Password=xxxx / pwd: "xxxx"；值排除占位符与变量引用
    re: /(?:^|[^A-Za-z0-9_])(?:password|passwd|pwd)\s*[:=]\s*["']?(?!<|\$\{?[A-Za-z_]|[A-Za-z_]+\.)[A-Za-z0-9_\-+/.=]{6,}/i
  },
  {
    name: "Bearer 字面量",
    re: /\bBearer\s+(?!\$|<|\{\{)[A-Za-z0-9_\-.]{16,}/
  },
  {
    name: "纯 hex 长串（token / API key 形状）",
    // 32+ 连续十六进制：能命中 48-hex 的转发 token、32-hex 的 Steam key；不会误报驼峰标识符/URL
    re: /\b[0-9A-Fa-f]{32,}\b/
  },
  {
    name: "供应商密钥前缀",
    re: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|nw_[A-Za-z0-9]{20,}|tca3_[A-Za-z0-9_-]{16,}|brz_[A-Za-z0-9._-]{10,})/
  }
];

/** hex 长串规则要排除的语境（git SHA / 校验和 / 许可证等） */
const HEX_ALLOW_CONTEXT = /(sha1|sha256|sha512|integrity|checksum|commit|revision|hash|license|git)/i;

const files = execSync("git ls-files", { encoding: "utf8" })
  .split(/\r?\n/)
  .filter(Boolean)
  .filter((f) => !SKIP_EXT.test(f) && !SKIP_PATH.test(f));

const hits = [];
for (const f of files) {
  let text;
  try {
    text = readFileSync(f, "utf8");
  } catch {
    continue; // 读不了的（符号链接等）跳过
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes(ALLOW_MARKER)) continue;
    for (const r of rules) {
      const m = line.match(r.re);
      if (!m) continue;
      if (r.name.startsWith("纯 hex") && HEX_ALLOW_CONTEXT.test(line)) continue;
      hits.push({ file: f, line: i + 1, rule: r.name, snippet: m[0].slice(0, 40) });
    }
  }
}

if (hits.length) {
  console.error("✗ 检测到疑似明文凭据（值已截断）：");
  for (const h of hits) console.error(`  ${h.file}:${h.line}  [${h.rule}]  ${h.snippet}...`);
  console.error(
    "\n处理方式：真实密钥请放 GitHub Secret / Worker secret，不要写进仓库；\n" +
      "确属误报（示例值、公开常量）就在该行加 `secretscan-ignore` 注释。"
  );
  process.exit(1);
}

console.log(`✓ 凭据扫描通过（${files.length} 个已跟踪文件，无高置信度明文密钥）`);
