// 对局赚钱榜（`/cash`）—— 独立 Worker 3（`wardogs-anticheat-friends`）的第三个页面
//
// 数据来自 D1 `match_cash` 表：cron 每分钟把在线玩家的**本局入账**存一份（见 `src/cron/cash.ts`），
// 按 `(match_id, steam_id)` 取**最大值**聚合。所以：
//   - 逐人、逐局（可以按 matchId 筛对局）；
//   - 有服务端历史（不像 NW 面板那个现金图只存在浏览器里、还只到阵营）；
//   - **中途退出的人不会丢** —— 增量采样，他最后一份样本留在库里。
//
// 关于 `cash`：它是 Nightwatch `/players` 的 `cash` 字段 = **本局赚到的钱**（局内入账，不是玩家存款、
// 也不是余额），局内单调递增、换局归零。所以「这局赚了多少」= 该局的最大值，不用管花销。
//
// 路由/鉴权在 `src/friends/index.ts`（Route：`wardogs.ksroido.art/cash*`，见 wrangler.friends.jsonc）。
//   GET /cash              → HTML 页面
//   GET /cash/api          → { matches: [...] }            近期对局概览
//   GET /cash/api?match=X  → { match, rows: [...] }        X 这一局的逐人榜单

import * as db from "../shared/db";
import type { Env } from "../shared/types";
import { json } from "../shared/util";

const STYLE = `
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;margin:0;background:#0f1115;color:#e6e8eb}
main{max-width:1000px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:20px;margin:0 0 6px}
.sub{color:#9aa4b2;margin:0 0 20px}
a{color:#3b82f6;text-decoration:none}
a:hover{text-decoration:underline}
section{background:#161a21;border:1px solid #2a2f3a;border-radius:10px;padding:16px 18px;margin:0 0 18px}
section>h2{font-size:15px;margin:0 0 12px}
.hint{color:#9aa4b2;font-size:12px;margin:0 0 10px}
.hint code{background:#1f242e;padding:1px 5px;border-radius:4px;font-size:12px}
.row{display:flex;gap:8px;margin:0 0 12px;align-items:center;flex-wrap:wrap}
select,input{padding:8px 10px;border-radius:8px;border:1px solid #2a2f3a;background:#0b0e14;color:#e6e8eb;font-size:13px}
input{flex:1;min-width:220px;font-family:ui-monospace,Menlo,Consolas,monospace}
button{padding:8px 14px;border-radius:8px;border:0;background:#3b82f6;color:#fff;font-size:13px;cursor:pointer}
button:hover{background:#2563eb}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid #232833;padding:7px 9px;text-align:left;vertical-align:top}
th{color:#9aa4b2;font-weight:600;font-size:12px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
tbody tr:hover{background:#1b2029}
tr.r1 td{background:rgba(212,175,55,.14)}
tr.r2 td{background:rgba(165,180,252,.10)}
tr.r3 td{background:rgba(180,120,60,.10)}
td.cash{font-weight:600;color:#34d399}
.sid{color:#6b7280;font:11px ui-monospace,SFMono-Regular,Menlo,monospace}
.left{color:#fbbf24}
.small{font-size:12px;color:#9aa4b2}
.small a{margin-right:10px}
`;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

export function cashPage(token: string): Response {
  const script = `
var TOKEN = ${JSON.stringify(token || "")};
var MATCHES = [];
function q(params){var u=new URLSearchParams();for(var k in params){if(params[k])u.set(k,params[k]);}if(TOKEN)u.set("token",TOKEN);return u.toString();}
function api(params){return fetch("/cash/api?"+q(params||{})).then(function(r){return r.json();});}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function n(v){var x=Number(v)||0;return x.toLocaleString("en-US");}
function ts(s){ if(!s) return ""; var d=new Date(s); return isNaN(d.getTime())?esc(s):d.toLocaleString(); }
function shortId(id){id=String(id||"");return id.length>18?id.slice(0,8)+"…"+id.slice(-6):id;}

function fillSelect(){
  var sel=document.getElementById("sel");
  sel.innerHTML=MATCHES.map(function(m){
    return '<option value="'+esc(m.match_id)+'">'+ts(m.started_at)+' · '+esc(m.map||"?")+' · '+n(m.players)+'人 · 榜首'+n(m.top_cash)+'</option>';
  }).join("");
}

function renderMatches(){
  var body=document.getElementById("matches");
  if(!MATCHES.length){body.innerHTML='<tr><td colspan="6" class="small">还没有数据（需要 cron 的 <code>cash_track</code> 开着，且 hook 已经收到过击杀转发）。</td></tr>';return;}
  body.innerHTML=MATCHES.map(function(m){
    return '<tr><td><a href="#" data-match="'+esc(m.match_id)+'">'+ts(m.started_at)+'</a></td>'+
      '<td>'+esc(m.map||"")+'</td>'+
      '<td class="num">'+n(m.players)+'</td>'+
      '<td class="num cash">'+n(m.top_cash)+'</td>'+
      '<td class="small">'+ts(m.last_seen)+'</td>'+
      '<td class="sid" title="'+esc(m.match_id)+'">'+esc(shortId(m.match_id))+'</td></tr>';
  }).join("");
  Array.prototype.forEach.call(document.querySelectorAll("[data-match]"),function(a){
    a.addEventListener("click",function(e){e.preventDefault();showMatch(a.getAttribute("data-match"));});
  });
}

function renderBoard(matchId,rows){
  document.getElementById("board-title").textContent = "对局榜单 · " + matchId;
  var matchLast = rows.reduce(function(mx,r){var t=Date.parse(r.last_seen||"");return isFinite(t)&&t>mx?t:mx;},0);
  var head='<tr><th class="num">#</th><th>玩家</th><th>阵营</th><th class="num">本局入账</th><th class="num">采样</th><th>首次看到</th><th>最后看到</th></tr>';
  if(!rows.length){document.getElementById("board").innerHTML=head+'<tr><td colspan="7" class="small">这一局没有数据。</td></tr>';return;}
  document.getElementById("board").innerHTML=head+rows.map(function(r,i){
    var last=Date.parse(r.last_seen||""); var left=(isFinite(last)&&matchLast&&(matchLast-last)>180000);
    var cls=i===0?"r1":i===1?"r2":i===2?"r3":"";
    return '<tr class="'+cls+'"><td class="num">'+(i+1)+'</td>'+
      '<td>'+esc(r.name||"")+'<div class="sid">'+esc(r.steam_id)+'</div></td>'+
      '<td>'+esc(r.faction||"")+'</td>'+
      '<td class="num cash">'+n(r.cash)+'</td>'+
      '<td class="num small">'+n(r.samples)+'</td>'+
      '<td class="small">'+ts(r.first_seen)+'</td>'+
      '<td class="small">'+ts(r.last_seen)+(left?' <span class="left">提前退出</span>':'')+'</td></tr>';
  }).join("");
}

function showMatch(id){
  if(!id) return;
  document.getElementById("board-title").textContent="载入中…";
  document.getElementById("board").innerHTML="";
  api({match:id}).then(function(d){renderBoard(id, d.rows||[]);});
  history.replaceState(null,"","/cash?match="+encodeURIComponent(id)+(TOKEN?"&token="+encodeURIComponent(TOKEN):""));
}

function loadMatches(){
  return api({}).then(function(d){
    MATCHES=d.matches||[]; renderMatches(); fillSelect();
    var want=new URLSearchParams(location.search).get("match");
    if(want){document.getElementById("sel").value=want;showMatch(want);}
    else if(MATCHES.length){showMatch(MATCHES[0].match_id);}
  });
}

document.getElementById("refresh").addEventListener("click",function(){document.getElementById("sel").value="";loadMatches();});
document.getElementById("sel").addEventListener("change",function(){showMatch(this.value);});
document.getElementById("load-btn").addEventListener("click",function(){var v=document.getElementById("manual").value.trim();if(v)showMatch(v);});
loadMatches();
`;

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>对局赚钱榜</title><style>${STYLE}</style></head>
<body><main>
<h1>对局赚钱榜（本局入账）</h1>
<p class="sub">数据每分钟从 Nightwatch 采集一次，落在我们自己的库里。
<a href="/dashboard${token ? "?token=" + encodeURIComponent(token) : ""}">→ 后台面板</a>　·　
<a href="/friends${token ? "?token=" + encodeURIComponent(token) : ""}">→ 部队好友排查</a></p>

<section>
<h2>近期对局</h2>
<p class="hint"><code>cash</code> = Nightwatch <code>/players</code> 的字段，<b>本局赚到的钱</b>（局内入账，不是存款/余额）。点时间可直接看该局榜单。</p>
<table><thead><tr><th>开始</th><th>地图</th><th class="num">人数</th><th class="num">榜首入账</th><th>最后一次采样</th><th>matchId</th></tr></thead>
<tbody id="matches"><tr><td colspan="6" class="small">加载中…</td></tr></tbody></table>
</section>

<section>
<h2 id="board-title">对局榜单</h2>
<div class="row">
  <select id="sel" style="min-width:320px"></select>
  <input id="manual" placeholder="或直接粘贴一个 matchId" />
  <button id="load-btn">查看</button>
  <button id="refresh">刷新</button>
</div>
<p class="hint">「提前退出」= 该玩家最后一次被采样比其他人都早 3 分钟以上（人走了，但**成绩照算**）。</p>
<table><thead></thead><tbody id="board"><tr><td class="small">加载中…</td></tr></tbody></table>
</section>
</main><script>${script}</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function cashApi(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const match = (url.searchParams.get("match") || "").trim();
  if (!match) return json({ matches: await db.listCashMatches(env.DB, 100) });
  return json({ match, rows: await db.listMatchCash(env.DB, match, 500) });
}
