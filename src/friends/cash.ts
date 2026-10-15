// 金钱排行榜（`/cash`）—— 独立 Worker 3（`wardogs-anticheat-friends`）
//
// 每个对局一块，块里两样东西：
//   1) **CASH THIS MATCH 图**（照 Nightwatch 面板的样子）：Total + 三个阵营各一条线，
//      上面是「当前值 + 相对本局第一次采样的涨幅」，鼠标划过去有十字线提示；
//   2) 该局**逐人金钱排行榜**（玩家 / SteamID / 本局入账），表头可点升/降序。
// 版式参考 NW 自己的 leaderboard，但只留最需要的那几列。
//
// 存储（都在 D1，cron 每分钟写一次，见 `src/cron/cash.ts`）：
//   - `match_cash`        逐人：`(match_id, steam_id)` 取**最大值**（钱只增不减，幂等）
//     → 谁赚了多少；**中途退出的人也在**（增量采样，最后一份样本留着）。
//   - `match_cash_series` 阵营时间序列：每分钟每阵营一条，`cash` = 当前在场该阵营所有人的 `cash` 之和
//     → NW 那张图（算法和 NW 面板自己一样：按阵营求和，所以会随进出服波动）。
//
// 关于 `cash`：Nightwatch `/players` 的字段 = **本局赚到的钱**（局内入账，不是存款/余额），
// 局内单调递增、换局归零。花销不用管。
//
// 路由/鉴权在 `src/friends/index.ts`（Route：`wardogs.ksroido.art/cash*`，见 wrangler.friends.jsonc）。
//   GET /cash              → HTML 页面
//   GET /cash/api          → { matches, rows, series }   最近 30 天所有对局的全部数据
//   GET /cash/api?match=X  → { match, rows, series }     只给 X 这一局

import * as db from "../shared/db";
import type { Env } from "../shared/types";
import { json } from "../shared/util";

/** `/cash` 一次拉多少天的对局（30 天，覆盖整个活动期还有余） */
const CASH_DAYS = 30;

const STYLE = `
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;margin:0;background:#0f1115;color:#e6e8eb}
main{max-width:1100px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:20px;margin:0 0 6px}
.sub{color:#9aa4b2;margin:0 0 16px}
a{color:#3b82f6;text-decoration:none}
a:hover{text-decoration:underline}
.row{display:flex;gap:8px;margin:0 0 14px;align-items:center;flex-wrap:wrap}
select,input{padding:8px 10px;border-radius:8px;border:1px solid #2a2f3a;background:#0b0e14;color:#e6e8eb;font-size:13px}
input{flex:1;min-width:180px}
select{min-width:300px}
button.btn{padding:8px 14px;border-radius:8px;border:0;background:#3b82f6;color:#fff;font-size:13px;cursor:pointer}
button.btn:hover{background:#2563eb}
.hint{color:#9aa4b2;font-size:12px;margin:0 0 16px}
.hint code{background:#1f242e;padding:1px 5px;border-radius:4px}
section{background:#161a21;border:1px solid #2a2f3a;border-radius:10px;padding:12px 14px;margin:0 0 16px}
section>h2{font-size:14px;margin:0 0 10px;font-weight:600}
section>h2 .meta{color:#9aa4b2;font-weight:400;font-size:12px;margin-left:8px}
.legend{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px}
.legend .item{display:flex;align-items:center;gap:6px;background:#0f1319;border:1px solid #262c37;border-radius:8px;padding:6px 10px;font-size:12px}
.legend .k{color:#c3cbd6;display:flex;align-items:center;gap:5px}
.legend .v{font-weight:700;font-variant-numeric:tabular-nums}
.legend .d{color:#9aa4b2;font-variant-numeric:tabular-nums}
.legend .d.up{color:#34d399}
.legend .d.down{color:#f87171}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block}
.chart{position:relative;background:#0b0e14;border:1px solid #232833;border-radius:8px;padding:6px 6px 0;margin:0 0 12px}
.chart svg{display:block;width:100%;height:auto}
.tip{position:absolute;pointer-events:none;background:#1b2029;border:1px solid #333b48;border-radius:6px;padding:6px 8px;font-size:12px;line-height:1.45;white-space:nowrap;display:none;z-index:5}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid #232833;padding:6px 9px;text-align:left;vertical-align:top}
th{color:#9aa4b2;font-weight:600;font-size:12px;cursor:pointer;user-select:none;white-space:nowrap}
th:hover{color:#e6e8eb}
th.num,td.num{text-align:right;font-variant-numeric:tabular-nums}
td.rank{color:#6b7280;width:44px}
td.cash{font-weight:600;color:#34d399}
tbody tr:hover{background:#1b2029}
.sid{color:#6b7280;font:11px ui-monospace,SFMono-Regular,Menlo,monospace}
.left{color:#fbbf24}
.small{font-size:12px;color:#9aa4b2}
`;

const SCRIPT_TEMPLATE = `
var TOKEN = __TOKEN__;
var ALL = [];        // 逐人（含 match_id / map）
var SERIES = [];     // 阵营时间序列（含 match_id / at / faction / cash）
var MATCHES = [];    // 对局列表（新的在前）
var LOADED = {};     // 已加载到本地数据的 match_id
var MATCH_LAST = {}; // match_id -> 该局最后一次采样时间（标「提前退出」）
var ORD = {};        // match_id -> 第几局（按开始时间从早到晚编号）
var sortKey = "cash", sortDir = -1;

var COLORS = { total:"#f5c542", valkyra:"#e05555", lonestar:"#5b8ff9", manticore:"#4ade80" };
var EXTRA = ["#c084fc","#22d3ee","#fb923c"];
function colorOf(key){
  if(COLORS[key]) return COLORS[key];
  var h=0; for(var i=0;i<key.length;i++) h=(h*31+key.charCodeAt(i))>>>0;
  return EXTRA[h%EXTRA.length];
}
function q(params){var u=new URLSearchParams();for(var k in params){if(params[k])u.set(k,params[k]);}if(TOKEN)u.set("token",TOKEN);return u.toString();}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function num(v){return (Number(v)||0).toLocaleString("en-US");}
function kfmt(v){v=Number(v)||0;return v>=10000?(v/1000).toFixed(2)+"k":num(Math.round(v));}
function ts(s){if(!s)return "";var d=new Date(s);return isNaN(d.getTime())?esc(s):d.toLocaleString("zh-CN",{hour12:false});}
function hm(s){return ts(s).replace(/^\\d+\\/\\d+\\/\\d+\\s*/,"");}
function shortId(id){id=String(id||"");return id.length>16?id.slice(0,8)+"…"+id.slice(-4):id;}

function index(){
  MATCH_LAST={}; ORD={};
  ALL.forEach(function(r){ var t=Date.parse(r.last_seen||"")||0; if(!(r.match_id in MATCH_LAST)||t>MATCH_LAST[r.match_id]) MATCH_LAST[r.match_id]=t; });
  MATCHES.slice().sort(function(a,b){return (Date.parse(a.started_at||"")||0)-(Date.parse(b.started_at||"")||0);})
    .forEach(function(m,i){ ORD[m.match_id]=i+1; });
}

function setData(d){
  if(d.matches) MATCHES=d.matches;
  if(d.rows) ALL=d.rows;
  if(d.series) SERIES=d.series;
  LOADED={}; (d.rows||[]).forEach(function(r){ LOADED[r.match_id]=1; });
  index();
}

function loadAll(){
  document.getElementById("tables").innerHTML='<section><p class="small">加载中…（最近 30 天全部对局）</p></section>';
  fetch("/cash/api?"+q({})).then(function(r){return r.json();}).then(function(d){ setData(d); fillSelect(); render(); });
}

function loadOne(mid){
  // 单局数据并进本地缓存（不清掉已有的，方便来回切）
  document.getElementById("tables").innerHTML='<section><p class="small">加载中…</p></section>';
  fetch("/cash/api?"+q({match:mid})).then(function(r){return r.json();}).then(function(d){
    (d.rows||[]).forEach(function(r){ if(!ALL.some(function(x){return x.match_id===r.match_id&&x.steam_id===r.steam_id;})) ALL.push(r); });
    (d.series||[]).forEach(function(s){ SERIES.push(s); });
    LOADED[mid]=1; index();
    render();
  });
}

function fillSelect(){
  var sel=document.getElementById("sel");
  var want=sel.value||new URLSearchParams(location.search).get("match")||"";
  sel.innerHTML='<option value="">最近 30 天全部对局（'+MATCHES.length+' 局 / '+ALL.length+' 人次）</option>'+MATCHES.map(function(m){
    return '<option value="'+esc(m.match_id)+'">第 '+(ORD[m.match_id]||"?")+' 局 · '+ts(m.started_at)+' · '+esc(m.map||"?")+' · '+num(m.players)+'人 · 榜首 '+num(m.top_cash)+'</option>';
  }).join("");
  if(want) sel.value=want;
}

function sortRows(list){
  var k=sortKey, dir=sortDir;
  return list.slice().sort(function(a,b){
    var x=a[k], y=b[k];
    if(k==="cash"||k==="samples"){ x=Number(x)||0; y=Number(y)||0; }
    else { x=String(x==null?"":x).toLowerCase(); y=String(y==null?"":y).toLowerCase(); }
    if(x<y) return -1*dir; if(x>y) return 1*dir; return 0;
  });
}

function tableHead(){
  function th(k,label,isNum){ return '<th data-k="'+k+'"'+(isNum?' class="num"':'')+'>'+label+((k===sortKey)?(sortDir>0?" ▲":" ▼"):"")+'</th>'; }
  return '<thead><tr><th class="rank">#</th>'+th("name","玩家")+th("steam_id","SteamID")+th("cash","本局入账",1)+th("last_seen","最后采样")+'</tr></thead>';
}

// ---- CASH THIS MATCH：把 series 按时间轴拼成 4 条线（Total = 三队之和，和 NW 一致）----
function buildSeries(mid){
  var pts = SERIES.filter(function(s){ return s.match_id===mid; });
  if(!pts.length) return null;
  var times=[], byAt={};
  pts.forEach(function(s){
    if(!byAt[s.at]){ byAt[s.at]={}; times.push(s.at); }
    byAt[s.at][s.faction]=Number(s.cash)||0;
  });
  times.sort();
  var facs={};
  pts.forEach(function(s){ facs[s.faction]=1; });
  var keys=Object.keys(facs).sort(function(a,b){
    var rank=function(n){ n=n.toLowerCase(); return n.indexOf("valkyra")>=0?0:n.indexOf("lonestar")>=0?1:n.indexOf("manticore")>=0?2:3; };
    var ra=rank(a), rb=rank(b); return ra!==rb?ra-rb:a.localeCompare(b);
  });
  var out=[{key:"total",label:"Total",color:COLORS.total,vals:times.map(function(t){
    var row=byAt[t], s=0; keys.forEach(function(f){ s+=row[f]||0; }); return s;
  })}];
  keys.forEach(function(f){
    var lk=f.toLowerCase(), name=f;
    if(lk.indexOf("valkyra")>=0) name="Valkyra"; else if(lk.indexOf("lonestar")>=0) name="Lonestar"; else if(lk.indexOf("manticore")>=0) name="Manticore";
    out.push({key:f,label:name,color:colorOf(lk.indexOf("valkyra")>=0?"valkyra":lk.indexOf("lonestar")>=0?"lonestar":lk.indexOf("manticore")>=0?"manticore":lk),vals:times.map(function(t){return byAt[t][f]||0;})});
  });

  // 裁掉结尾的「换局塌陷」：新一局开始时玩家 cash 归零，但 hook 可能还没换 current_match，
  // 于是旧 match_id 会多出几个接近 0 的点（NW 面板不会遇到，因为他只画当前局）。
  // 规则：从尾部往前，只要「三队合计」低于峰值的 20% 就丢掉（正常局末不会掉到 20% 以下）。
  var totals=out[0].vals, peakTotal=0;
  totals.forEach(function(v){ if(v>peakTotal) peakTotal=v; });
  var cut=times.length-1;
  while(cut>0 && peakTotal>0 && totals[cut] < peakTotal*0.2) cut--;
  if(cut<times.length-1){ out.forEach(function(l){ l.vals=l.vals.slice(0,cut+1); }); times=times.slice(0,cut+1); }

  // 每条线的首值 / 峰值 / 末值，页面上直接给「峰值」（一局打完看这个最实在）
  out.forEach(function(l){
    l.first=l.vals[0]||0;
    l.last=l.vals[l.vals.length-1]||0;
    var m=0; l.vals.forEach(function(v){ if(v>m) m=v; });
    l.peak=m;
  });
  return {times:times, lines:out};
}

function legendHtml(s){
  return '<div class="legend">'+s.lines.map(function(l){
    var d=(l.peak||0)-(l.first||0), pct=(l.first>0)?(d/l.first*100):0;
    var cls=d>0?"up":(d<0?"down":"");
    var arrow=d>0?"▲":(d<0?"▼":"·");
    return '<div class="item" title="首值 '+num(l.first)+' / 峰值 '+num(l.peak)+' / 末值 '+num(l.last)+'"><span class="k"><span class="dot" style="background:'+l.color+'"></span>'+esc(l.label)+'</span>'+
      '<span class="v">'+num(l.peak)+'</span>'+
      '<span class="d '+cls+'">'+arrow+' '+kfmt(Math.abs(d))+(l.first>0?' ('+(pct>=0?'+':'')+pct.toFixed(1)+'%)':'')+'</span></div>';
  }).join("")+'</div>';
}

// 简单手绘 SVG 折线图：3~4 条线 + 网格 + 右端数值 + 鼠标十字线提示
function chartHtml(s, uid){
  var W=1000, H=250, PL=62, PR=76, PT=14, PB=26;
  var iw=W-PL-PR, ih=H-PT-PB;
  var max=0;
  s.lines.forEach(function(l){ l.vals.forEach(function(v){ if(v>max) max=v; }); });
  if(max<=0) max=1;
  var step=Math.pow(10,Math.floor(Math.log10(max)));
  max=Math.ceil(max/step)*step;
  var n=s.times.length;
  var x=function(i){ return PL + (n<=1?iw/2:(i/(n-1))*iw); };
  var y=function(v){ return PT + ih - (v/max)*ih; };
  var grid="";
  for(var g=0; g<=4; g++){
    var gv=max*g/4, gy=y(gv);
    grid+='<line x1="'+PL+'" y1="'+gy+'" x2="'+(W-PR)+'" y2="'+gy+'" stroke="#232833" stroke-width="1"/>'+
          '<text x="'+(PL-8)+'" y="'+(gy+4)+'" fill="#6b7280" font-size="11" text-anchor="end">'+kfmt(gv)+'</text>';
  }
  var lines="";
  s.lines.forEach(function(l){
    var d="";
    l.vals.forEach(function(v,i){ d+=(i?" L":"M")+x(i).toFixed(1)+" "+y(v).toFixed(1); });
    lines+='<path d="'+d+'" fill="none" stroke="'+l.color+'" stroke-width="2"/>';
    var lastv=l.vals[n-1];
    lines+='<circle cx="'+x(n-1).toFixed(1)+'" cy="'+y(lastv).toFixed(1)+'" r="3" fill="'+l.color+'"/>'+
           '<text x="'+(x(n-1)+7)+'" y="'+(y(lastv)+4)+'" fill="'+l.color+'" font-size="11">'+kfmt(lastv)+'</text>';
  });
  var axis='<text x="'+PL+'" y="'+(H-8)+'" fill="#6b7280" font-size="11">'+esc(hm(s.times[0]))+'</text>'+
           '<text x="'+(W-PR)+'" y="'+(H-8)+'" fill="#6b7280" font-size="11" text-anchor="end">'+esc(hm(s.times[n-1]))+'</text>';
  return '<div class="chart" id="ch-'+uid+'">'+
    '<svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none" data-w="'+W+'" data-pl="'+PL+'" data-pr="'+PR+'" data-n="'+n+'">'+
      grid+'<line id="cross-'+uid+'" x1="0" y1="'+PT+'" x2="0" y2="'+(PT+ih)+'" stroke="#4b5563" stroke-width="1" style="display:none"/>'+
      lines+axis+'</svg>'+
    '<div class="tip" id="tip-'+uid+'"></div></div>';
}

function render(){
  var sel=document.getElementById("sel").value;
  var qv=document.getElementById("search").value.trim().toLowerCase();

  // 选中某一局但本地没有它的数据 → 单独拉
  if(sel && !LOADED[sel]){ loadOne(sel); return; }

  var kept=ALL.filter(function(r){
    if(sel && r.match_id!==sel) return false;
    if(qv && String(r.name||"").toLowerCase().indexOf(qv)<0 && String(r.steam_id||"").indexOf(qv)<0) return false;
    return true;
  });
  var groups={}, keys=[];
  kept.forEach(function(r){ if(!groups[r.match_id]){groups[r.match_id]=[];keys.push(r.match_id);} groups[r.match_id].push(r); });
  var order=MATCHES.map(function(m){return m.match_id;});
  keys.sort(function(a,b){ var ia=order.indexOf(a), ib=order.indexOf(b); if(ia<0)ia=1e9; if(ib<0)ib=1e9; return ia-ib; });

  if(!keys.length){
    document.getElementById("tables").innerHTML='<section><p class="small">没有数据。需要 cron 的 <code>cash_track</code> 开着，并且 hook 已经收到过击杀转发（才有对局 id）。</p></section>';
    document.getElementById("count").textContent="";
    return;
  }
  var meta={}; MATCHES.forEach(function(m){meta[m.match_id]=m;});

  document.getElementById("tables").innerHTML=keys.map(function(mid,gi){
    var rows=sortRows(groups[mid]);
    var m=meta[mid]||{};
    var ml=MATCH_LAST[mid]||0;
    var s=buildSeries(mid);
    var start=ts(m.started_at||rows[0].first_seen);
    var end=ts((s&&s.times.length?s.times[s.times.length-1]:"")||ml);
    var body=rows.map(function(r,i){
      var last=Date.parse(r.last_seen||"")||0;
      var left=(ml && last && (ml-last)>180000);
      return '<tr><td class="rank">'+(i+1)+'</td>'+
        '<td>'+esc(r.name||"")+'</td>'+
        '<td class="sid">'+esc(r.steam_id)+'</td>'+
        '<td class="num cash">'+num(r.cash)+'</td>'+
        '<td class="small">'+ts(r.last_seen)+(left?' <span class="left">提前退出</span>':'')+'</td></tr>';
    }).join("");
    return '<section>'+
      '<h2>第 '+(ORD[mid]||"?")+' 局 <span class="meta">'+start+' – '+end+' · '+esc(m.map||rows[0].map||"")+' · '+rows.length+' 人 · 最高 '+num(rows[0].cash)+' · 对局 '+esc(shortId(mid))+'</span></h2>'+
      (s? legendHtml(s)+chartHtml(s,"g"+gi) : '<p class="small">这一局没有阵营曲线数据（该局采样时还没写入 series，或 cash_track 当时关着）。</p>')+
      '<table>'+tableHead()+'<tbody>'+body+'</tbody></table></section>';
  }).join("");

  Array.prototype.forEach.call(document.querySelectorAll("th[data-k]"),function(th){
    th.addEventListener("click",function(){
      var k=th.getAttribute("data-k");
      if(sortKey===k) sortDir=-sortDir; else { sortKey=k; sortDir=(k==="cash"||k==="samples")?-1:1; }
      render();
    });
  });

  // 图表交互：移动鼠标 → 最近的采样点 + 各条线的值
  keys.forEach(function(mid,gi){
    var s=buildSeries(mid); if(!s) return;
    var wrap=document.getElementById("ch-g"+gi); if(!wrap) return;
    var svg=wrap.querySelector("svg"), cross=document.getElementById("cross-g"+gi), tip=document.getElementById("tip-g"+gi);
    var n=s.times.length;
    wrap.addEventListener("mousemove",function(ev){
      var box=svg.getBoundingClientRect();
      var W=1000, PL=62, PR=76, iw=W-PL-PR;
      var vx=(ev.clientX-box.left)/box.width*W;
      var i=Math.round((vx-PL)/iw*(n-1));
      if(i<0)i=0; if(i>n-1)i=n-1;
      var px=PL+(n<=1?iw/2:(i/(n-1))*iw);
      cross.setAttribute("x1",px); cross.setAttribute("x2",px); cross.style.display="";
      tip.innerHTML='<div>'+esc(ts(s.times[i]))+'</div>'+s.lines.map(function(l){
        return '<div><span class="dot" style="background:'+l.color+';display:inline-block;margin-right:5px"></span>'+esc(l.label)+' '+num(l.vals[i])+'</div>';
      }).join("");
      tip.style.display="";
      var leftPx=(px/W)*box.width;
      tip.style.left=Math.min(Math.max(leftPx+12,0), box.width-tip.offsetWidth-4)+"px";
      tip.style.top="10px";
    });
    wrap.addEventListener("mouseleave",function(){ cross.style.display="none"; tip.style.display="none"; });
  });

  document.getElementById("count").textContent="共 "+kept.length+" 行 / "+keys.length+" 局（本地时间）";
}

function setup(){
  document.getElementById("sel").addEventListener("change",function(){
    var v=this.value;
    history.replaceState(null,"","/cash"+(v?"?match="+encodeURIComponent(v):""));
    if(v && !LOADED[v]) loadOne(v); else render();
  });
  document.getElementById("search").addEventListener("input",render);
  document.getElementById("refresh").addEventListener("click",loadAll);
  loadAll();
}
setup();
`;

/** 页面脚本（把 token 注入模板） */
function scriptFor(token: string): string {
  return SCRIPT_TEMPLATE.replace("__TOKEN__", JSON.stringify(token || ""));
}

export function cashPage(token: string): Response {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>金钱排行榜</title><style>${STYLE}</style></head>
<body><main>
<h1>金钱排行榜</h1>
<p class="sub">最近 30 天的每个对局一块：上面是这一局的「CASH THIS MATCH」图（三队 + 合计，每分钟一个点），下面是逐人榜。点表头可升/降序。<a href="/dashboard${token ? "?token=" + encodeURIComponent(token) : ""}">→ 后台面板</a></p>

<div class="row">
  <select id="sel"></select>
  <input id="search" placeholder="按名字 / SteamID 搜" />
  <button class="btn" id="refresh">刷新</button>
</div>
<p class="hint"><code>cash</code> = Nightwatch 的「<b>本局赚到的钱</b>」（局内入账，不是存款/余额）；局内只增不减，所以每人每局取最大值。<b>中途退出的人也在榜上</b>（标「提前退出」，成绩照算）。曲线上的数字是<b>该队本局峰值</b>（当前在场所有人之和的最大值；换局瞬间全部归零，已忽略）。本地时间显示。</p>

<div id="tables"></div>
<p class="small" id="count"></p>
</main><script>${scriptFor(token)}</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function cashApi(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const match = (url.searchParams.get("match") || "").trim();
  if (match) {
    const [rows, series] = await Promise.all([
      db.listMatchCash(env.DB, match, 1000),
      db.listCashSeries(env.DB, [match], 5000)
    ]);
    return json({ match, rows, series });
  }
  const matches = await db.listCashMatches(env.DB, CASH_DAYS, 2000);
  const ids = matches
    .map((m) => String((m as { match_id?: unknown }).match_id ?? ""))
    .filter(Boolean);
  const [rows, series] = await Promise.all([
    db.listMatchCashForMatches(env.DB, ids, 50000),
    db.listCashSeries(env.DB, ids, 50000)
  ]);
  return json({ matches, rows, series });
}
