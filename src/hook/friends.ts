// GET /friends —— 部队好友排查（抓窥屏/串通）
//
// 输入一个部队 tag（如 PORN / [PORN]），页面会：
//   1) 从当前在线玩家列表里找出所有名字带该 tag 的「本队成员」；
//   2) 逐个查这些成员 Steam 好友列表（GetFriendList）；
//   3) 找出「当前也在本局、但名字里没有该 tag」的好友，按**被多少个本队成员加为好友**（共同好友数）排序。
// 共同好友越多 = 越可疑（很可能是窥屏/报点/小号串通）。
//
// 入口：https://wardogs.ksroido.art/friends
// 鉴权：走 hook Worker 的 GET 鉴权约定（ADMIN_TOKEN）；为方便浏览器访问，支持 ?token=<ADMIN_TOKEN>。
//       未配置 ADMIN_TOKEN 时不鉴权（仅开发期），线上建议配置。

import { CONFIG } from "../shared/config";
import { getPlayers } from "../shared/rcon";
import { getFriendLists, getSteamProfiles, type SteamProfile } from "../shared/steam";
import type { Env } from "../shared/types";
import { extractPlayerList, hasPlayersArray, type PlayerInfo } from "../shared/util";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/** 去掉用户可能带上的括号，只留 tag 本体 */
function normTag(raw: string): string {
  return raw.trim().replace(/[[\]【】()（）{}<>]/g, "").trim();
}

/** 玩家名是否带指定部队 tag：支持 [TAG] / 【TAG】 / (TAG) / （TAG） / <TAG>，忽略大小写 */
function hasTag(name: string, tag: string): boolean {
  const t = tag.toLowerCase();
  if (!t) return false;
  const n = name.toLowerCase();
  return (
    n.includes(`[${t}]`) ||
    n.includes(`【${t}】`) ||
    n.includes(`(${t})`) ||
    n.includes(`（${t}）`) ||
    n.includes(`<${t}>`)
  );
}

const STYLE = `
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;margin:0;background:#0f1115;color:#e6e8eb}
main{max-width:1150px;margin:0 auto;padding:24px}
h1{font-size:20px;margin:0 0 6px}
.hint{color:#9aa4b2;margin:0 0 16px}
.hint code,.summary code{background:#1f242e;padding:1px 5px;border-radius:4px}
form{display:flex;gap:8px;margin:0 0 18px}
input{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#161a21;color:#e6e8eb;font-size:15px}
button{padding:10px 18px;border-radius:8px;border:0;background:#3b82f6;color:#fff;font-size:15px;cursor:pointer}
button:hover{background:#2563eb}
.summary{background:#161a21;border:1px solid #2a2f3a;border-radius:8px;padding:10px 12px;margin:0 0 14px;color:#c3cad6}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid #232833;padding:8px 10px;text-align:left;vertical-align:top}
th{color:#9aa4b2;font-weight:600}
td.num{text-align:right;font-variant-numeric:tabular-nums}
tr.hot td{background:rgba(239,68,68,.12)}
tr.hot td.num:first-child{color:#ef4444;font-weight:700}
.via{color:#9aa4b2;font-size:13px}
.sid{color:#6b7280;font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
.err{color:#f87171}.warn{color:#fbbf24}.ok{color:#34d399}
`;

function page(title: string, content: string): Response {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(
    title
  )}</title><style>${STYLE}</style></head><body><main>${content}</main></body></html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}

function formHtml(tag: string, token: string | null): string {
  const hidden = token ? `<input type="hidden" name="token" value="${esc(token)}">` : "";
  return `<h1>部队好友排查</h1>
<p class="hint">输入部队 tag（如 <code>PORN</code> 或 <code>[PORN]</code>）：查「本队成员的好友里，当前也在本局、但名字没有该 tag」的玩家；
<b>共同好友越多越可疑</b>（用来抓窥屏 / 报点 / 小号串通）。</p>
<form method="get" action="/friends">${hidden}
  <input name="tag" value="${esc(tag)}" placeholder="部队 tag，例如 PORN" autofocus autocomplete="off">
  <button type="submit">查询</button>
</form>`;
}

interface Suspect {
  player: PlayerInfo;
  /** 本队中把他加为好友的成员名 */
  via: string[];
}

const VIS_LABEL: Record<number, string> = { 1: "私密", 2: "仅好友", 3: "公开" };

async function resultsHtml(env: Env, tag: string): Promise<string> {
  if (!env.STEAM_API_KEY) return `<p class="err">未配置 STEAM_API_KEY，无法查询好友列表。</p>`;

  const res = await getPlayers(env);
  if (!res.ok || !hasPlayersArray(res.data)) {
    return `<p class="err">拉取当前在线玩家失败（NW 未登录或接口异常），稍后再试。</p>`;
  }
  const players = extractPlayerList(res.data).filter((p) => p.steamId);
  const members = players.filter((p) => hasTag(p.name, tag));
  if (members.length === 0) {
    return `<p class="warn">当前在线没有名字里带 <code>[${esc(tag)}]</code> 的玩家。</p>`;
  }
  const memberIds = new Set(members.map((m) => m.steamId));

  const lists = await getFriendLists(
    env.STEAM_API_KEY,
    members.map((m) => m.steamId),
    CONFIG.friendLookupMaxMembers
  );
  const privateCount = members.filter((m) => lists.get(m.steamId) === null).length;

  const byId = new Map(players.map((p) => [p.steamId, p]));
  const counts = new Map<string, Suspect>();
  for (const m of members) {
    const friends = lists.get(m.steamId);
    if (!friends) continue; // 私密/查不到
    for (const fid of friends) {
      if (memberIds.has(fid)) continue; // 本队成员之间不算
      const other = byId.get(fid);
      if (!other) continue; // 不在本局
      let e = counts.get(fid);
      if (!e) {
        e = { player: other, via: [] };
        counts.set(fid, e);
      }
      e.via.push(m.name);
    }
  }
  const suspects = [...counts.values()].sort(
    (a, b) => b.via.length - a.via.length || a.player.name.localeCompare(b.player.name)
  );

  const profiles = suspects.length
    ? await getSteamProfiles(env.STEAM_API_KEY, suspects.map((s) => s.player.steamId))
    : new Map<string, SteamProfile>();

  const rows = suspects
    .map((s) => {
      const prof = profiles.get(s.player.steamId);
      const lvl = prof && prof.level >= 0 ? String(prof.level) : "?";
      const region = prof?.region ?? "—";
      const vis = prof ? VIS_LABEL[prof.visibility] ?? "?" : "-";
      const hot = s.via.length >= 2 ? ' class="hot"' : "";
      return `<tr${hot}>
  <td class="num">${s.via.length}</td>
  <td>${esc(s.player.name)}</td>
  <td>${esc(s.player.faction || "—")}</td>
  <td class="num">${esc(lvl)}</td>
  <td>${esc(region)}</td>
  <td>${esc(vis)}</td>
  <td class="via">${s.via.map(esc).join("、")}</td>
  <td class="sid">${esc(s.player.steamId)}</td>
</tr>`;
    })
    .join("");

  const table = suspects.length
    ? `<table>
<thead><tr><th>共同好友</th><th>玩家</th><th>阵营</th><th>等级</th><th>区域</th><th>资料</th><th>与本队谁是好友</th><th>steamId</th></tr></thead>
<tbody>${rows}</tbody></table>`
    : `<p class="ok">没发现「非本队 tag、但和本队成员是好友」的在线玩家。</p>`;

  return `<div class="summary">
  本队在线成员 <b>${members.length}</b> 人：${members.map((m) => esc(m.name)).join("、")}<br>
  好友列表私密/查不到 <b>${privateCount}</b> 人 · 命中可疑好友 <b>${suspects.length}</b> 人（<b>共同好友 ≥ 2</b> 高亮）
</div>${table}`;
}

export async function friendsPage(env: Env, rawTag: string | null, token: string | null): Promise<Response> {
  const tag = rawTag ? normTag(rawTag) : "";
  if (!tag) return page("部队好友排查", formHtml("", token));
  const body = formHtml(tag, token) + (await resultsHtml(env, tag));
  return page(`部队好友排查 - [${tag}]`, body);
}
