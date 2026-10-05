#!/usr/bin/env node
// 一次性数据修复：清理 Nightwatch 面板 bans 表里「双重申诉提示」的封禁理由。
//
// ## 背景
// 老代码的 CONFIG.regionBanReason 末尾已经带了「申诉请加Q群」，而 banPlayer() 又用
// withAppealNote() 追加了一次「 | 申诉请加群」，于是发出去的封禁理由变成：
//
//     检测到steam账户风险 为了局内其他玩家体验已自动踢出 申诉请加Q群 | 申诉请加群
//
// 代码侧早已修好（regionBanReason 末尾不再带 Q 群），所以**新封禁是干净的**，
// 但已经发出去的这几条在面板里还带着重复文案。
//
// ## 为什么是「解封 + 重新封」
// Nightwatch **没有「修改封禁理由」的接口**（前端 js/api.js 只有 bans / createBan / unban，
// bans 表格每行也只有 Unban 按钮）。要改理由只能先 DELETE 再 POST。
// 代价：封禁时间 bannedAtUtc 会变成现在，面板的封禁时长统计往前挪；
// 解封到重封之间有几百毫秒窗口。expiresAtUtc 会原样保留，所以临时封禁不会被改成永久。
//
// ## 幂等
// 每次只改「申诉提示出现多于一次 / 同时含 Q 群与不带 Q 群两种写法」的封禁。
// 修完之后再跑一遍是 no-op。默认 --dry-run，要真改加 --apply。
//
// ## 用法
//   NIGHTWATCH_USERNAME=… NIGHTWATCH_PASSWORD=… node scripts/fix-ban-reasons.mjs [--apply]
//
// 正常用 GitHub Actions 跑（见 .github/workflows/fix-ban-reasons.yml），
// secrets 已配好，不用手动传。

const BASE = "https://nightwatch.wardogshub.net";

/** 规范申诉提示，必须与 CONFIG.banReasonSuffix 保持一致 */
const CANON = "申诉请加群";
/** 老代码用的另一种写法，只出现在要清理的那批封禁里 */
const LEGACY = "申诉请加Q群";

const APPLY = process.argv.includes("--apply");

function log(...a) {
  console.log(...a);
}

/**
 * 归一化一条封禁理由：把重复的申诉提示去掉，只在末尾留一个规范的。
 * 返回 null 表示这条不需要改。
 */
export function normalizeReason(reason) {
  if (!reason) return null;
  const hasCanon = reason.includes(CANON);
  const hasLegacy = reason.includes(LEGACY);
  const appearances = (reason.match(new RegExp(CANON, "g")) || []).length;
  // 判定「脏」：规范提示出现多次，或同时出现了两种写法
  const dirty = appearances > 1 || (hasCanon && hasLegacy);
  if (!dirty) return null;

  // 先摘掉末尾的规范提示，再清掉遗留写法，最后统一补一个回去
  let body = reason.trim();
  body = body.replace(new RegExp("\\s*\\|\\s*" + CANON + "\\s*$"), "");
  body = body.split(LEGACY).join("");
  // 收尾清理可能留下的孤立分隔符 / 空白
  body = body.replace(/\s*\|\s*$/, "").trim();

  if (!body) return null;
  return `${body} | ${CANON}`;
}

async function login(user, pass) {
  const r = await fetch(`${BASE}/api/identity/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userName: user, password: pass })
  });
  if (!r.ok) throw new Error(`登录失败 HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const token = j.accessToken ?? j.token;
  if (!token) throw new Error("登录返回里没有 accessToken");
  return token;
}

async function api(token, method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { ok: r.ok, status: r.status, data };
}

async function main() {
  const user = process.env.NIGHTWATCH_USERNAME;
  const pass = process.env.NIGHTWATCH_PASSWORD;
  if (!user || !pass) {
    log("缺少 NIGHTWATCH_USERNAME / NIGHTWATCH_PASSWORD");
    process.exit(2);
  }

  log(`模式：${APPLY ? "实际修改 (--apply)" : "只预览 (--dry-run)"}`);
  const token = await login(user, pass);

  // serverId：优先读缓存的，拿不到再问 NW 要列表
  const sid = "01a0ec3f-43b2-7ddc-9068-a164c8018c8a";
  const bansRes = await api(token, "GET", `/api/servers/${encodeURIComponent(sid)}/bans`);
  if (!bansRes.ok) {
    throw new Error(`读取封禁列表失败 HTTP ${bansRes.status}: ${JSON.stringify(bansRes.data).slice(0, 200)}`);
  }
  const raw = bansRes.data;
  // GET /bans 返回 { bans: [...] }，不是裸数组
  const bans = Array.isArray(raw) ? raw : Array.isArray(raw?.bans) ? raw.bans : [];
  log(`面板封禁总数：${bans.length}`);

  const targets = [];
  for (const b of bans) {
    const fixed = normalizeReason(String(b.reason ?? ""));
    if (fixed) targets.push({ ban: b, fixed });
  }

  if (targets.length === 0) {
    log("没有需要清理的封禁（幂等 ✓）");
    return;
  }
  log(`需要清理：${targets.length} 条\n`);

  let done = 0;
  let failed = 0;
  for (const { ban, fixed } of targets) {
    const steamId = String(ban.steamId ?? "");
    const name = String(ban.playerName ?? steamId);
    log(`── ${name} (${steamId})`);
    log(`   旧：${ban.reason}`);
    log(`   新：${fixed}`);

    if (!APPLY) {
      log("   （dry-run，跳过）");
      continue;
    }

    // 先记下原到期时间，重封时原样带回，避免把临时封禁变成永久
    const expiresAtUtc = ban.expiresAtUtc ?? null;

    const un = await api(token, "DELETE", `/api/servers/${encodeURIComponent(sid)}/bans/${encodeURIComponent(steamId)}`);
    if (!un.ok) {
      log(`   ✗ 解封失败 HTTP ${un.status}：${JSON.stringify(un.data).slice(0, 160)}`);
      failed++;
      continue;
    }

    const re = await api(token, "POST", `/api/servers/${encodeURIComponent(sid)}/bans`, {
      steamId,
      reason: fixed,
      playerName: name,
      ...(expiresAtUtc ? { expiresAtUtc } : {})
    });
    if (!re.ok) {
      // 重封失败 = 现在这个人是真被解开了。必须报出来，别让它悄悄溜掉。
      log(`   ✗✗ 重封失败 HTTP ${re.status}：${JSON.stringify(re.data).slice(0, 160)}`);
      log(`      !! ${name} 现在处于未封禁状态，需要手工重新封一次`);
      failed++;
      continue;
    }
    log("   ✓ 已重封");
    done++;
    // 两次请求之间尽量不留窗口
    await new Promise((r) => setTimeout(r, 100));
  }

  log(`\n完成：成功 ${done} 条，失败 ${failed} 条`);
  if (!APPLY && targets.length) {
    log("这是 dry-run。确认无误后加 --apply（或用 workflow_dispatch 勾 apply）真正执行。");
  }
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error("失败：" + (e?.message ?? e));
  process.exit(1);
});