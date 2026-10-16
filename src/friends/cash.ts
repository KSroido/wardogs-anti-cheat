// 金钱排行榜（`/cash`）—— 独立 Worker 3（`wardogs-anticheat-friends`）
//
// 照着 Nightwatch 面板 Overview 那张「CASH THIS MATCH」抄的（js/cash-chart.js 的 canvas 画法）：
//   - 每个对局一块：上面是图（Total + Valkyra / Lonestar / Manticore 四条线，每分钟一个点，
//     图例可点隐藏/显示某条线，鼠标有十字线 tooltip），下面是该局逐人金钱排行榜；
//   - canvas：dpr 缩放、4 条网格、max×1.12 留白、Total 线下 0.12 半透明填充、画线 shadowBlur 发光、
//     线宽 total 2.4 / 队线 1.6、右端点一个圆点 + 数值小牌 —— 全是 NW 同款参数；
//   - 配色也是 NW wardogs 主题同款（#d4af37 / #e05a5a / #5b9bd5 / #5cb87a）。
//
// 和 NW 的差异（写明，别当成 bug）：
//   - NW 只画「当前正在打的这一局」，数据只存在**浏览器 sessionStorage**（关页面就没了，最多 2160 点）；
//     我们落在 D1（`match_cash_series`，cron 每分钟采样），所以**每一局都有一张、永久可回看**；
//   - NW 的换局重置靠「matchKey 变了 / 地图变了 / 记分板清零」清空数组；我们按 match_id 天然分块，
//     另外把换局瞬间误记进旧局的「归零尾巴」裁掉（buildSeries 里的 20% 规则）；
//   - 图例的「涨幅」NW 是当前值相对第一个点；我们给「峰值相对第一个点」（一局打完看峰值最实在，
//     悬停提示里有首值/峰值/末值）。
//
// 逐人榜的口径：`cash` = NW `/players` 的字段 = **本局赚到的钱**（局内入账，不是存款/余额），
// 局内只增不减、换局归零 → 每人每局取最大值（`match_cash` 表）。中途退出的人也在（标「提前退出」）。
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

/** 图表 canvas 高度（NW 的 #cash-canvas 是 280px） */
const CHART_H = 280;

const STYLE = `
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;margin:0;background:#0b0f12;color:#eaeaea}
main{max-width:1100px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:20px;margin:0 0 6px}
.sub{color:#8b9aa6;margin:0 0 16px}
a{color:#d4af37;text-decoration:none}
a:hover{text-decoration:underline}
.row{display:flex;gap:8px;margin:0 0 14px;align-items:center;flex-wrap:wrap}
select,input{padding:8px 10px;border-radius:8px;border:1px solid rgba(90,106,117,.4);background:#0b0f12;color:#eaeaea;font-size:13px}
input{flex:1;min-width:180px}
select{min-width:300px}
button.btn{padding:8px 14px;border-radius:8px;border:0;background:#d4af37;color:#1a1506;font-size:13px;cursor:pointer;font-weight:600}
button.btn:hover{filter:brightness(1.1)}
button.btn2{padding:6px 12px;border-radius:8px;border:1px solid rgba(90,106,117,.5);background:transparent;color:#c3cbd6;font-size:12px;cursor:pointer}
button.btn2:hover{border-color:#d4af37;color:#d4af37}
input[type=datetime-local]{padding:7px 9px;border-radius:8px;border:1px solid rgba(90,106,117,.4);background:#0b0f12;color:#eaeaea;font-size:13px}
label.small{color:#8b9aa6;font-size:12px;display:inline-flex;align-items:center;gap:6px}
.hint{color:#8b9aa6;font-size:12px;margin:0 0 16px}
.hint code{background:#141a20;padding:1px 5px;border-radius:4px}
section{background:#141a20;border:1px solid rgba(90,106,117,.28);border-radius:10px;padding:14px 16px;margin:0 0 18px}
section>h2{font-size:15px;margin:0 0 12px;font-weight:600}
section>h2 .meta{color:#8b9aa6;font-weight:400;font-size:12px;margin-left:8px}
.card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
.card-head h3{margin:0;font-size:12px;letter-spacing:.08em;text-transform:uppercase}
.card-head .hint{margin:0;font-size:11px;text-align:right}
/* NW 同款图例按钮：可点隐藏/显示某条线 */
.cash-legend{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}
.legend-btn{border:1px solid rgba(90,106,117,.4);background:#0b0f12;border-radius:8px;padding:8px 10px;cursor:pointer;text-align:left;min-width:140px;color:#eaeaea;font:inherit}
.legend-btn.off{opacity:.4}
.legend-btn .k{display:block;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#8b9aa6}
.legend-btn .v{font-weight:700;font-variant-numeric:tabular-nums}
.legend-btn .d{font-size:11px;font-variant-numeric:tabular-nums}
.legend-btn .d.up{color:#5cb87a}
.legend-btn .d.down{color:#e05a5a}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block}
.dot.total{background:#d4af37}
.dot.valkyra{background:#e05a5a}
.dot.lonestar{background:#5b9bd5}
.dot.manticore{background:#5cb87a}
.cash-box{position:relative;margin:0 0 14px}
#cash-canvas{width:100%;height:${CHART_H}px;display:block;background:#0b0f12;border:1px solid rgba(90,106,117,.28);border-radius:8px}
.cash-tip{position:absolute;pointer-events:none;background:#141a20;border:1px solid rgba(90,106,117,.4);border-radius:8px;padding:8px 10px;font-size:12px;display:none;z-index:5;line-height:1.5;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.4)}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid rgba(90,106,117,.22);padding:6px 9px;text-align:left;vertical-align:top}
th{color:#8b9aa6;font-weight:600;font-size:12px;cursor:pointer;user-select:none;white-space:nowrap}
th:hover{color:#eaeaea}
th.num,td.num{text-align:right;font-variant-numeric:tabular-nums}
td.rank{color:#8b9aa6;width:44px}
td.cash{font-weight:600;color:#5cb87a}
tbody tr:hover{background:rgba(90,106,117,.12)}
.sid{color:#8b9aa6;font:11px ui-monospace,SFMono-Regular,Menlo,monospace}
.left{color:#d4af37}
.small{font-size:12px;color:#8b9aa6}
`;

const SCRIPT_TEMPLATE = `
var TOKEN = __TOKEN__;
var CHART_H = __CHART_H__;
var ALL = [];        // 逐人（含 match_id / map）
var SERIES = [];     // 阵营时间序列（含 match_id / at / faction / cash）
var MATCHES = [];    // 对局列表（新的在前）
var LOADED = {};     // 已加载到本地数据的 match_id
var MATCH_LAST = {}; // match_id -> 该局最后一次采样时间（标「提前退出」）
var ORD = {};        // match_id -> 第几局（按开始时间从早到晚编号）
var sortKey = "cash", sortDir = -1;

// NW wardogs 主题同款配色
var COLORS = { total:"#d4af37", valkyra:"#e05a5a", lonestar:"#5b9bd5", manticore:"#5cb87a" };
var EXTRA = ["#c084fc","#22d3ee","#fb923c"];
function colorOf(key){
  if(COLORS[key]) return COLORS[key];
  var h=0; for(var i=0;i<key.length;i++) h=(h*31+key.charCodeAt(i))>>>0;
  return EXTRA[h%EXTRA.length];
}
function q(params){var u=new URLSearchParams();for(var k in params){if(params[k])u.set(k,params[k]);}if(TOKEN)u.set("token",TOKEN);return u.toString();}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function num(v){return (Number(v)||0).toLocaleString("en-US");}
function fmt(n){n=Number(n)||0;return n>=1000?(n/1000).toFixed(2).replace(/\\.00$/,"")+"k":String(Math.round(n));}
function ts(s){if(!s)return "";var d=new Date(s);return isNaN(d.getTime())?esc(s):d.toLocaleString("zh-CN",{hour12:false});}
function hm(s){if(!s)return "";var d=new Date(s);return isNaN(d.getTime())?"":d.toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit",hour12:false});}
function shortId(id){id=String(id||"");return id.length>16?id.slice(0,8)+"…"+id.slice(-4):id;}
function pad(i){return i<10?"0"+i:""+i;}
function hhmmss(d){return pad(d.getHours())+":"+pad(d.getMinutes())+":"+pad(d.getSeconds());}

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

// ---- 把 series 拼成 NW 同款的数据点数组 [{t, total, valkyra, lonestar, manticore, ...}] ----
// 返回「一段」曲线的数据（series 已按 epoch 分好段，见 buildSegments）。
function buildSegment(pts){
  var times=[], byAt={};
  pts.forEach(function(s){
    var t = s.at || s.minute;
    if(!byAt[t]){ byAt[t]={}; times.push(t); }
    byAt[t][s.faction]=Number(s.cash)||0;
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

  // 裁掉结尾的「换局塌陷」：新一局开始时玩家 cash 归零，但旧数据（无 epoch 分段）里
  // 旧局尾声的高值和新局开头的归零值混在同一段。规则：从尾部往前，只要「三队合计」
  // 低于该段峰值的 20% 就丢掉（正常局末不会掉到 20% 以下；段首的假山由 buildSegments 切段解决）。
  var totals=out[0].vals, peakTotal=0;
  totals.forEach(function(v){ if(v>peakTotal) peakTotal=v; });
  var cut=times.length-1;
  while(cut>0 && peakTotal>0 && totals[cut] < peakTotal*0.2) cut--;
  if(cut<times.length-1){ out.forEach(function(l){ l.vals=l.vals.slice(0,cut+1); }); times=times.slice(0,cut+1); }

  // 每条线的首值 / 峰值 / 末值，图例上给「峰值」（一局打完看这个最实在）
  out.forEach(function(l){
    l.first=l.vals[0]||0;
    l.last=l.vals[l.vals.length-1]||0;
    var m=0; l.vals.forEach(function(v){ if(v>m) m=v; });
    l.peak=m;
  });
  return {times:times, lines:out};
}

/**
 * 把一个 match 的 series 按「局」切段。
 *
 * 新数据：每行带 epoch（hook 收到 match_state PreMatch 时 +1），直接按 epoch 分组 ——
 *   同一 matchId 的第 1 局 / 第 2 局 / … 各自成段，上一局的钱永远不会画进新局。
 * 旧数据（epoch 全为 0 / 缺失）：按「Total 骤降 >50%」切开 —— 换局瞬间全场归零是唯一会
 *   掉一半以上的场景（正常局内即使大波人退服也不会）。
 */
function buildSegments(mid){
  var pts = SERIES.filter(function(s){ return s.match_id===mid; });
  if(!pts.length) return [];
  var hasEpoch = pts.some(function(s){ return Number(s.epoch)>0; });
  if(hasEpoch){
    var byEpoch={};
    pts.forEach(function(s){ var e=Number(s.epoch)||0; (byEpoch[e]=byEpoch[e]||[]).push(s); });
    return Object.keys(byEpoch).sort(function(a,b){return Number(a)-Number(b);}).map(function(e){
      var seg=buildSegment(byEpoch[e]);
      seg.epoch=Number(e);
      return seg;
    });
  }
  // 旧数据：按时间排序后，Total 相邻两点骤降 >50% → 断开成新段
  var all = buildSegment(pts);
  var totals = all.lines[0].vals, times = all.times;
  var segs=[], cur={times:[], lines:null};
  function flush(){
    if(cur.times.length<2) return; // 单点段没意义（画不出线），丢弃
    var idx = times.map(function(t){ return cur.times.indexOf(t)>=0; });
    // 重新按 all 的行切出每条线在该段的值
    cur.lines = all.lines.map(function(l){
      return {key:l.key,label:l.label,color:l.color,vals:l.vals.filter(function(v,i){ return idx[i]; })};
    });
    // 重新计算首/峰/末
    cur.lines.forEach(function(l){
      l.first=l.vals[0]||0; l.last=l.vals[l.vals.length-1]||0;
      var m=0; l.vals.forEach(function(v){ if(v>m) m=v; }); l.peak=m;
    });
    segs.push(cur);
  }
  for(var i=0;i<times.length;i++){
    if(cur.times.length){
      var prevTot=totals[i-1], thisTot=totals[i];
      if(prevTot>0 && thisTot < prevTot*0.5){ flush(); cur={times:[], lines:null}; }
    }
    cur.times.push(times[i]);
  }
  flush();
  return segs;
}

// NW 同款图例按钮：当前值（这里给峰值）+ 涨幅；可点隐藏/显示该线
function legendHtml(s, uid){
  return '<div class="cash-legend" id="lg-'+uid+'">'+s.lines.map(function(l){
    var d=(l.peak||0)-(l.first||0), pct=(l.first>0)?(d/l.first*100):0;
    var cls=d>=0?"up":"down";
    var arrow=d>=0?"▲":"▼";
    return '<button type="button" class="legend-btn" data-series="'+esc(l.key)+'" data-uid="'+uid+'" title="首值 '+num(l.first)+' / 峰值 '+num(l.peak)+' / 末值 '+num(l.last)+'">'+
      '<span class="k"><span class="dot '+esc(l.key.toLowerCase())+'" style="background:'+l.color+'"></span>'+esc(l.label)+'</span>'+
      '<span class="v">'+num(l.peak)+'</span>'+
      '<span class="d '+cls+'">'+arrow+' '+fmt(Math.abs(d))+' ('+(d>=0?"+":"")+pct.toFixed(1)+'%)</span></button>';
  }).join("")+'</div>';
}

// ---- canvas 画图（NW js/cash-chart.js 的 draw() 同款：网格 / 填充 / 发光 / 端点小牌）----
function drawChart(s, uid){
  var canvas=document.getElementById("cv-"+uid); if(!canvas) return;
  var ctx=canvas.getContext("2d");
  var dpr=window.devicePixelRatio||1;
  var cssW=canvas.clientWidth||canvas.parentElement.clientWidth||1000;
  var cssH=CHART_H;
  canvas.width=Math.floor(cssW*dpr); canvas.height=Math.floor(cssH*dpr);
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,cssW,cssH);

  var pad={l:44,r:72,t:16,b:28};
  var w=cssW-pad.l-pad.r, h=cssH-pad.t-pad.b;
  var n=s.times.length;
  var vis=s.lines.filter(function(l){return !l.hidden;});
  var max=1;
  vis.forEach(function(l){ l.vals.forEach(function(v){ if(v>max) max=v; }); });
  max=max*1.12;

  function xAt(i){ return n<2 ? pad.l+w*0.06 : pad.l+(i/(n-1))*w; }
  function yAt(v){ return pad.t+(1-v/max)*h; }

  // 网格 + 刻度（NW：4 格， secondary 色 0.28 透明度）
  ctx.strokeStyle="rgba(90,106,117,0.28)"; ctx.lineWidth=1;
  ctx.font="11px system-ui,Segoe UI,sans-serif"; ctx.fillStyle="#8b9aa6";
  for(var g=0;g<=4;g++){
    var y=pad.t+(h*g)/4;
    ctx.beginPath(); ctx.moveTo(pad.l,y); ctx.lineTo(pad.l+w,y); ctx.stroke();
    ctx.fillText(fmt(max*(1-g/4)),8,y+4);
  }
  // 时间轴
  ctx.fillText(hm(s.times[0]),pad.l,cssH-8);
  ctx.fillText(hm(s.times[n-1]),pad.l+w-36,cssH-8);

  function hexA(hex,a){
    var hh=String(hex||"").replace("#","").trim();
    if(hh.length===3) hh=hh[0]+hh[0]+hh[1]+hh[1]+hh[2]+hh[2];
    var nn=parseInt(hh,16); if(!hh||isNaN(nn)) return "rgba(212,175,55,"+a+")";
    return "rgba("+(nn>>16)+","+((nn>>8)&255)+","+(nn&255)+","+a+")";
  }

  // Total 线下的半透明填充（NW 同款 alpha 0.12）
  var totalLine=s.lines.filter(function(l){return l.key==="total"&&!l.hidden;})[0];
  if(totalLine){
    ctx.beginPath();
    totalLine.vals.forEach(function(v,i){ var x=xAt(i),y=yAt(v); if(i===0)ctx.moveTo(x,y); else ctx.lineTo(x,y); });
    ctx.lineTo(xAt(n-1),pad.t+h); ctx.lineTo(xAt(0),pad.t+h); ctx.closePath();
    ctx.fillStyle=hexA(totalLine.color,0.12); ctx.fill();
  }

  // 画线（NW：total 2.4 / 队线 1.6，shadowBlur 8 发光）
  vis.forEach(function(l){
    ctx.beginPath();
    l.vals.forEach(function(v,i){ var x=xAt(i),y=yAt(v); if(i===0)ctx.moveTo(x,y); else ctx.lineTo(x,y); });
    ctx.strokeStyle=l.color;
    ctx.lineWidth=l.key==="total"?2.4:1.6;
    ctx.shadowColor=l.color; ctx.shadowBlur=8;
    ctx.stroke(); ctx.shadowBlur=0;
  });

  // Total 端点：圆点 + 数值小牌（NW 同款）
  if(totalLine){
    var ex=xAt(n-1), ey=yAt(totalLine.vals[n-1]);
    ctx.fillStyle=totalLine.color;
    ctx.beginPath(); ctx.arc(ex,ey,4,0,Math.PI*2); ctx.fill();
    ctx.fillRect(ex+8,ey-10,56,18);
    ctx.fillStyle="#1a1506";
    ctx.fillText(fmt(totalLine.vals[n-1]),ex+14,ey+3);
  }

  // hover 十字线（ redraw 时画在 hover 位置）
  if(s.hoverIndex!=null && s.hoverIndex>=0 && s.hoverIndex<n){
    var hx=xAt(s.hoverIndex);
    ctx.strokeStyle="rgba(234,234,234,0.25)";
    ctx.beginPath(); ctx.moveTo(hx,pad.t); ctx.lineTo(hx,pad.t+h); ctx.stroke();
  }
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

  // 先把每个 match 的分段曲线算好（一个 matchId 可能含多局：Season 2 同图多局共用 matchId）
  var segsByMatch={};
  keys.forEach(function(mid){ segsByMatch[mid]=buildSegments(mid); });

  var html="", chartKeys=[];
  keys.forEach(function(mid,gi){
    var rows=sortRows(groups[mid]);
    var m=meta[mid]||{};
    var ml=MATCH_LAST[mid]||0;
    var segs=segsByMatch[mid];
    var start=ts(m.started_at||rows[0].first_seen);
    var lastT=(segs.length&&segs[segs.length-1].times.length)?segs[segs.length-1].times[segs[segs.length-1].times.length-1]:"";
    var end=ts(lastT||ml);
    var body=rows.map(function(r,i){
      var last=Date.parse(r.last_seen||"")||0;
      var left=(ml && last && (ml-last)>180000);
      return '<tr><td class="rank">'+(i+1)+'</td>'+
        '<td>'+esc(r.name||"")+'</td>'+
        '<td class="sid">'+esc(r.steam_id)+'</td>'+
        '<td class="num cash">'+num(r.cash)+'</td>'+
        '<td class="small">'+ts(r.last_seen)+(left?' <span class="left">提前退出</span>':'')+'</td></tr>';
    }).join("");
    // 每段一张图（同 matchId 的第 1 局 / 第 2 局 / …）
    var chartsHtml;
    if(!segs.length){
      chartsHtml='<p class="small">这一局没有阵营曲线数据（该局采样时还没写入 series，或 cash_track 当时关着）。</p>';
    } else {
      chartsHtml=segs.map(function(s,si){
        var uid="g"+gi+"_"+si;
        chartKeys.push({mid:mid, uid:uid, seg:s});
        var st=ts(s.times[0]), en=ts(s.times[s.times.length-1]);
        var label=segs.length>1
          ? '<span class="meta">'+st+' – '+en+'</span>'
          : '<span class="meta">每分钟一个采样点 · 点图例可隐藏/显示线条</span>';
        return '<div class="card-head"><h3>Cash this match</h3>'+label+'</div>'+
          legendHtml(s,uid)+'<div class="cash-box"><canvas id="cv-'+uid+'" height="'+CHART_H+'"></canvas><div class="cash-tip" id="tip-'+uid+'"></div></div>';
      }).join("");
    }
    html+='<section>'+
      '<h2>第 '+(ORD[mid]||"?")+' 局 <span class="meta">'+start+' – '+end+' · '+esc(m.map||rows[0].map||"")+' · '+rows.length+' 人 · 最高 '+num(rows[0].cash)+' · 对局 '+esc(shortId(mid))+'</span></h2>'+
      chartsHtml+
      '<table>'+tableHead()+'<tbody>'+body+'</tbody></table></section>';
  });
  document.getElementById("tables").innerHTML=html;

  Array.prototype.forEach.call(document.querySelectorAll("th[data-k]"),function(th){
    th.addEventListener("click",function(){
      var k=th.getAttribute("data-k");
      if(sortKey===k) sortDir=-sortDir; else { sortKey=k; sortDir=(k==="cash"||k==="samples")?-1:1; }
      render();
    });
  });

  // 图例点击 → 隐藏/显示线条（NW 同款 toggle）
  Array.prototype.forEach.call(document.querySelectorAll(".legend-btn"),function(btn){
    btn.addEventListener("click",function(){
      var uid=btn.getAttribute("data-uid"), key=btn.getAttribute("data-series");
      var s=CHARTS[uid]; if(!s) return;
      s.lines.forEach(function(l){ if(l.key===key) l.hidden=!l.hidden; });
      btn.classList.toggle("off", !!s.lines.filter(function(l){return l.key===key;})[0].hidden);
      drawChart(s, uid);
    });
  });

  // 画每张图 + 绑定鼠标交互
  chartKeys.forEach(function(ck){
    var s=ck.seg;
    var uid=ck.uid;
    CHARTS[uid]=s;
    drawChart(s,uid);

    var tip=document.getElementById("tip-"+uid);
    var canvas=document.getElementById("cv-"+uid);
    if(!canvas) return;
    var pad={l:44,r:72,t:16,b:28};
    s.hoverIndex=null;
    canvas.addEventListener("mousemove",function(e){
      var rect=canvas.getBoundingClientRect();
      var w=rect.width-pad.l-pad.r;
      var n=s.times.length;
      var i=Math.round(((e.clientX-rect.left-pad.l)/w)*(n-1));
      i=Math.max(0,Math.min(n-1,i));
      s.hoverIndex=i;
      tip.style.display="block";
      tip.style.left=Math.min(e.clientX-rect.left+12, rect.width-190)+"px";
      tip.style.top="16px";
      tip.innerHTML='<div>'+esc(hhmmss(new Date(s.times[i])))+'</div>'+s.lines.map(function(l){
        return '<div><span class="dot" style="background:'+l.color+';display:inline-block;margin-right:5px"></span>'+esc(l.label)+' '+num(l.vals[i])+'</div>';
      }).join("");
      drawChart(s,uid);
    });
    canvas.addEventListener("mouseleave",function(){
      s.hoverIndex=null; tip.style.display="none"; drawChart(s,uid);
    });
    window.addEventListener("resize",function(){ drawChart(s,uid); });
  });

  document.getElementById("count").textContent="共 "+kept.length+" 行 / "+keys.length+" 局（本地时间）";
}

var CHARTS={};   // uid -> 曲线段数据（保存 hidden / hoverIndex 状态）

// ---------- 时间段赚钱统计（跨局加和：每局「时段末 cash − 时段初 cash」求和） ----------
function localInput(d){
  // Date → <input type="datetime-local"> 需要的本地时间字符串 'YYYY-MM-DDTHH:MM'
  function p(n){ return n<10?"0"+n:""+n; }
  return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+"T"+p(d.getHours())+":"+p(d.getMinutes());
}
function loadWindow(){
  var fv=document.getElementById("win-from").value, tv=document.getElementById("win-to").value;
  if(!fv||!tv) return;
  var from=new Date(fv), to=new Date(tv);
  var box=document.getElementById("win-result");
  box.innerHTML='<p class="small">统计中…</p>';
  fetch("/cash/api?"+q({from: from.toISOString(), to: to.toISOString()})).then(function(r){return r.json();}).then(function(d){
    if(d.error){ box.innerHTML='<p class="small">出错了：'+esc(d.error)+'</p>'; return; }
    var ms=d.matches||[], rows=d.rows||[];
    var head='<p class="small">时段 '+esc(ts(d.from))+' – '+esc(ts(d.to))+'　·　命中 '+ms.length+' 局'+
      (ms.length?'（'+ms.map(function(m){ return '第 '+(ORD[m.match_id]||"?")+' 局 '+esc(hm(m.first_min))+'–'+esc(hm(m.last_min)); }).join('、')+'）':'')+
      '　·　有统计的玩家 '+rows.length+' 人</p>';
    if(!ms.length||!rows.length){
      box.innerHTML=head+'<p class="small">这段时间没有采样数据。逐人快照从 2026-10-16 起才有（cron 每分钟一份）。</p>';
      return;
    }
    var body=rows.map(function(r,i){
      var detail=(r.byMatch||[]).filter(function(x){return x.earned;}).map(function(x){
        return '第 '+(ORD[x.match_id]||"?")+' 局 '+(x.earned>0?"+":"")+num(x.earned);
      }).join('　');
      return '<tr><td class="rank">'+(i+1)+'</td>'+
        '<td>'+esc(r.name||"")+'</td>'+
        '<td class="sid">'+esc(r.steam_id)+'</td>'+
        '<td class="num cash">'+(r.earned>0?"+":"")+num(r.earned)+'</td>'+
        '<td class="small">'+esc(detail)+'</td></tr>';
    }).join("");
    box.innerHTML=head+'<table><thead><tr><th class="rank">#</th><th>玩家</th><th>SteamID</th><th class="num">时段赚钱</th><th>各局明细</th></tr></thead><tbody>'+body+'</tbody></table>';
  });
}
function quickWin(hours){
  var to=new Date(), from=new Date(to.getTime()-hours*3600*1000);
  document.getElementById("win-from").value=localInput(from);
  document.getElementById("win-to").value=localInput(to);
  loadWindow();
}
function setupWin(){
  // 默认：最近 6 小时（自动统计一次，打开页面就有东西看）
  quickWin(6);
  document.getElementById("win-run").addEventListener("click",loadWindow);
  document.getElementById("win-1h").addEventListener("click",function(){ quickWin(1); });
  document.getElementById("win-6h").addEventListener("click",function(){ quickWin(6); });
  document.getElementById("win-24h").addEventListener("click",function(){ quickWin(24); });
  // 「打满今天」：今天 00:00 → 现在
  document.getElementById("win-today").addEventListener("click",function(){
    var now=new Date(), start=new Date(now.getFullYear(),now.getMonth(),now.getDate(),0,0,0);
    document.getElementById("win-from").value=localInput(start);
    document.getElementById("win-to").value=localInput(now);
    loadWindow();
  });
}

function setup(){
  document.getElementById("sel").addEventListener("change",function(){
    var v=this.value;
    history.replaceState(null,"","/cash"+(v?"?match="+encodeURIComponent(v):""));
    if(v && !LOADED[v]) loadOne(v); else render();
  });
  document.getElementById("search").addEventListener("input",render);
  document.getElementById("refresh").addEventListener("click",loadAll);
  setupWin();
  loadAll();
}
setup();
`;

/** 页面脚本（把 token / 画布高度注入模板） */
function scriptFor(token: string): string {
  return SCRIPT_TEMPLATE.replace("__TOKEN__", JSON.stringify(token || "")).replace("__CHART_H__", String(CHART_H));
}

export function cashPage(token: string): Response {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>金钱排行榜</title><style>${STYLE}</style></head>
<body><main>
<h1>金钱排行榜</h1>
<p class="sub">最近 30 天的每个对局一块：上面是这一局的「Cash this match」（照 Nightwatch 面板那张图做的：三队 + 合计，每分钟一个点），下面是逐人榜。点表头可升/降序。<a href="/dashboard${token ? "?token=" + encodeURIComponent(token) : ""}">→ 后台面板</a></p>

<section>
<div class="card-head"><h3>时间段赚钱统计</h3><span class="hint">跨局加和：每局「时段末 cash − 时段初 cash」</span></div>
<div class="row">
  <label class="small">从 <input type="datetime-local" id="win-from" /></label>
  <label class="small">到 <input type="datetime-local" id="win-to" /></label>
  <button class="btn" id="win-run">统计</button>
  <button class="btn2" id="win-1h">最近 1 小时</button>
  <button class="btn2" id="win-6h">最近 6 小时</button>
  <button class="btn2" id="win-24h">最近 24 小时</button>
  <button class="btn2" id="win-today">今天 00:00 起</button>
</div>
<p class="hint">选一段时间（精确到分钟），该时段内**每一局**都算一次「时段末的 cash − 时段初的 cash」，然后**跨局加和**得到每个人这段时间赚了多少。时段开始后才进服的人，初值取他第一次被采到的值（也就是他在这段时间赚的钱）。<b>逐人分钟快照从 2026-10-16 起才有。</b></p>
<div id="win-result"></div>
</section>

<div class="row">
  <select id="sel"></select>
  <input id="search" placeholder="按名字 / SteamID 搜" />
  <button class="btn" id="refresh">刷新</button>
</div>
<p class="hint"><code>cash</code> = Nightwatch 的「<b>本局赚到的钱</b>」（局内入账，不是存款/余额）；局内只增不减，所以每人每局取最大值。<b>中途退出的人也在榜上</b>（标「提前退出」，成绩照算）。图例上的数字是<b>该队本局峰值</b>（当前在场所有人之和的最大值；换局瞬间全部归零，已忽略）。数据落在我们的 D1 里，NW 面板那张只存在浏览器里、关页面就没 —— 这里每局都永久可回看。本地时间显示。</p>

<div id="tables"></div>
<p class="small" id="count"></p>
</main><script>${scriptFor(token)}</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function cashApi(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const from = (url.searchParams.get("from") || "").trim();
  const to = (url.searchParams.get("to") || "").trim();
  if (from && to) return cashWindow(env, from, to);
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

/** 把任意时间输入归整成快照 `minute` 的格式 `YYYY-MM-DDTHH:MM:00.000Z` */
function toMinute(v: string): string {
  const d = new Date(v);
  if (!Number.isNaN(d.getTime())) return `${d.toISOString().slice(0, 16)}:00.000Z`;
  return `${v.slice(0, 16)}:00.000Z`;
}

/** 一次统计最多算多少局（每局一次 D1 查询；Workers 单请求子请求有上限，30 足够覆盖一天） */
const WINDOW_MAX_MATCHES = 30;

/**
 * **时间段赚钱统计**：给定 `[from, to]`（归整到分钟），对该时段内**每一局**算
 *   `该玩家在本局的 时段末 cash − 时段初 cash`
 * 再把这几个数**跨局加和** → 每个人在这段时间赚了多少。
 *
 * 与「逐人榜（每局最大值）」的区别：那是「这一局一共赚了多少」，这是「这段时间赚了多少」——
 * 中间如果换过局，`cash` 会归零，所以必须按局分别算差值再相加，不能直接拿跨局的两个值相减。
 */
async function cashWindow(env: Env, fromRaw: string, toRaw: string): Promise<Response> {
  const fromMin = toMinute(fromRaw);
  const toMin = toMinute(toRaw);
  if (toMin < fromMin) return json({ error: "结束时间早于开始时间" });

  const found = await db.cashWindowMatches(env.DB, fromMin, toMin);
  const used = found.slice(0, WINDOW_MAX_MATCHES);

  const agg = new Map<string, {
    steam_id: string;
    name: string;
    faction: string;
    earned: number;
    first_cash: number;
    last_cash: number;
    byMatch: Array<{ match_id: string; epoch: number; earned: number; first_cash: number; last_cash: number }>;
  }>();

  for (const m of used) {
    const rows = await db.cashWindowByMatch(env.DB, m.match_id, m.epoch, fromMin, toMin);
    for (const r of rows) {
      const cur = agg.get(r.steam_id) ?? {
        steam_id: r.steam_id,
        name: r.name ?? "",
        faction: r.faction ?? "",
        earned: 0,
        first_cash: 0,
        last_cash: 0,
        byMatch: []
      };
      cur.earned += r.earned;
      cur.first_cash += r.first_cash;
      cur.last_cash += r.last_cash;
      if (r.name) cur.name = r.name;
      if (r.faction) cur.faction = r.faction;
      cur.byMatch.push({ match_id: m.match_id, epoch: m.epoch, earned: r.earned, first_cash: r.first_cash, last_cash: r.last_cash });
      agg.set(r.steam_id, cur);
    }
  }

  const rows = [...agg.values()].sort((a, b) => b.earned - a.earned);
  return json({
    from: fromMin,
    to: toMin,
    truncated: found.length > used.length,
    matches: used,
    rows,
    total: rows.reduce((s, r) => s + r.earned, 0)
  });
}
