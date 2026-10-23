// 后台面板（/dashboard）：白名单增删改查 + 功能开关 + 文案，全部存 D1（settings 表 / flags 表）。
//
// 路由（由 index.ts 分发，都需 ADMIN_TOKEN）：
//   GET  /dashboard               → HTML 页面
//   GET  /dashboard/api           → { lists, switches, texts, reservedValid }
//   POST /dashboard/api/lists/<key>    body { values: string[] }   名单（一行一条）
//   POST /dashboard/api/switches/<key> body { value: "0"|"1" }     开关
//   POST /dashboard/api/texts/<key>    body { value: string }      文本（原样保存，可含换行）

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import type { Env } from "../shared/types";
import { json } from "../shared/util";

export const LIST_META: { key: db.SettingKey; label: string; hint: string; perLine?: boolean }[] = [
  { key: "whitelist", label: "业力白名单（Kinja）", hint: "初始业力 150 + 自动平衡跳过；规则照常判定" },
  { key: "vacWhitelist", label: "VAC 白名单", hint: "只豁免 VAC 墙（最近 600 天内有 Steam 封禁记录的封禁）" },
  { key: "steamWhitelist", label: "Steam 风险白名单", hint: "豁免全部 Steam 风险检查（区域/等级/私密/无资料页/VAC）+ 自动回溯解封" },
  { key: "vipList", label: "VIP", hint: "不发进服私聊规则，只发全服欢迎广播" },
  { key: "welcomeList", label: "赞助商（欢迎广播）", hint: "进服/新局时全服欢迎" },
  { key: "adminLeaveWatch", label: "管理下线监测名单", hint: "这些人的 leave 事件会全服播报" },
  { key: "steamBlockedCodes", label: "区域黑名单", hint: "这些国家会被封禁（如 TH KH IN MM PH ID RU）" },
  {
    key: "joinMessages",
    label: "进服私聊须知（每行一条，按顺序发）",
    hint: "玩家进服时逐条私聊（间隔 joinMessageGapSeconds 秒）；**留空 = 用 config.ts 的默认文案**。改完约 1 分钟生效",
    perLine: true
  }
];

/**
 * 「文本」类设置：**单段文字**（`settings` 表里存原始字符串，不是 JSON 数组），留空 = 回退 config 默认值。
 * 与名单的区别：名单一行一条、会去重；文本原样保存（可含换行）。
 */
export const TEXT_META: {
  key: string;
  label: string;
  hint: string;
  fallback: string;
  /** 可选：附带一个数字参数，渲染在同一个板块里、和文案一起保存（key 存 D1 settings） */
  num?: { key: string; label: string; suffix: string; fallback: string; hint?: string };
}[] = [
  {
    key: "truckNotice",
    label: "卡车规则播报文案",
    hint: "**留空 = 用 config.ts 里的 truckNotice**。改完约 1 分钟生效",
    fallback: CONFIG.truckNotice,
    num: {
      key: "truck_notice_interval",
      label: "播报间隔",
      suffix: "分钟",
      hint: "**留空 = 关闭该功能**（不再定时播报）；不填就是 12 分钟",
      fallback: String(CONFIG.truckNoticeIntervalMinutes)
    }
  }
];

/**
 * 「数字」类设置：存 D1 `settings`（纯文本数字），面板渲染成**一行小输入框**（不是大 textarea）。
 * 这些是「预留位数量自动调整」的参数，页面上收在一个板块里。
 */
export const NUM_META: { key: string; label: string; suffix: string; fallback: string }[] = [
  { key: "reserved_auto_minutes", label: "每", suffix: "分钟检测一次", fallback: String(CONFIG.reservedAutoIntervalMinutes) },
  { key: "reserved_auto_target", label: "期望调整到", suffix: "人", fallback: String(CONFIG.reservedAutoTargetPlayers) },
  { key: "reserved_auto_min", label: "预留位下限", suffix: "（不会调到更低）", fallback: String(CONFIG.reservedAutoMinSlots) },
  { key: "reserved_auto_max", label: "预留位上限", suffix: "（不会调到更高）", fallback: String(CONFIG.reservedAutoMaxSlots) },
  { key: "reserved_auto_step", label: "每次最多步进", suffix: "个（超出上下限时按边界截断）", fallback: String(CONFIG.reservedAutoStep) },
  { key: "reserved_auto_wtarget", label: "目标空闲预留位", suffix: "（平时留几个空着）", fallback: String(CONFIG.reservedAutoIdleTarget) },
  { key: "reserved_auto_wextra", label: "人太多时额外多留", suffix: "（A≥Y 时目标 = 上个值 + 这个）", fallback: String(CONFIG.reservedAutoIdleExtra) }
];

/**
 * 「对局计分间隔（Tick）」的时段表：每段 = **2 个数字**（起始小时 + 该段秒数），默认 3 段共 **6 个**，面板可改。
 * 每段从起始小时生效到下一段的起始小时（最后一段绕到次日 0 点）；秒数会被夹到 NW 允许的 18~30。
 */
export const TICK_META: { hourKey: string; secKey: string; defHour: number; defSec: number }[] = CONFIG.tickDefault.map(
  (t, i) => ({ hourKey: `tick_h${i + 1}`, secKey: `tick_s${i + 1}`, defHour: t.hour, defSec: t.seconds })
);

/** 给 API 回显 / 保存校验用的扁平清单（6 个 key） */
export const TICK_KEYS = TICK_META.flatMap((m) => [
  { key: m.hourKey, fallback: String(m.defHour) },
  { key: m.secKey, fallback: String(m.defSec) }
]);

/**
 * 「低客流模式」的可调项：**时间窗 2 个时刻**（`HH:MM`，北京时间）+ **人数阈值** + 退出余量，面板可改。
 * 时间窗命中 **或** 在线人数 < 阈值 → 切低客流设置（开区域黑名单、关等级/私密/无资料/VAC + 关高延迟踢）；
 * 条件都消失就恢复。开关是「功能开关」里的 `night_mode`。
 */
export const NIGHT_META: { key: string; label: string; suffix: string; fallback: string; numeric?: boolean }[] = [
  { key: "night_mode_off_time", label: "时间窗开始", suffix: "（北京时间 HH:MM）", fallback: CONFIG.lowTrafficStartTime },
  { key: "night_mode_on_time", label: "时间窗结束", suffix: "（北京时间 HH:MM，可跨零点）", fallback: CONFIG.lowTrafficEndTime },
  { key: "night_mode_threshold", label: "少于", suffix: "人即切低客流（任何时候，含夜里）", fallback: String(CONFIG.lowTrafficPlayerThreshold), numeric: true },
  { key: "night_mode_exit_margin", label: "退出余量", suffix: "人（回到 阈值+余量 才恢复，防抖）", fallback: String(CONFIG.lowTrafficExitMargin), numeric: true }
];

export const SWITCH_FLAGS: { key: string; label: string; defaultOff?: boolean }[] = [
  { key: "region_country", label: "Steam 风险：区域黑名单（真封禁）" },
  { key: "region_level", label: "Steam 风险：等级过低（真封禁）" },
  { key: "region_privacy", label: "Steam 风险：账号私密（真封禁）" },
  { key: "region_noprofile", label: "Steam 风险：未创建资料页（真封禁）" },
  { key: "region_vac", label: "Steam 风险：VAC+游戏封禁（600 天内 → 封禁）", defaultOff: true },
  { key: "cash_track", label: "对局赚钱统计（每局逐人入账 → /cash）" },
  { key: "auto_balance", label: "自动平衡" },
  { key: "reserved_grant", label: "暖服免排卡赠送（每天一次，给最早到的 20 人）" },
  { key: "reserved_draw", label: "暖服抽奖（每天一次，随机 1 人）" },
  { key: "reserved_auto", label: "预留位数量自动调整（把「空着的预留位」调到目标值：空太多就 −1、快用满就 +1，每轮只动 1 个）", defaultOff: true },
  { key: "tick_auto", label: "对局计分间隔（Tick）自动切换（按「对局计分间隔」板块的时段表改 NW 的 scorePeriod）" },
  { key: "night_mode", label: "低客流模式（时间窗 或 在线人数 < 阈值 → 放宽 Steam 限制 + 关 NW 高延迟踢）" },
  { key: "warmup_tip", label: "暖服提示悄悄话" },
  { key: "qq_warm", label: "暖服挂机积分（Q群机器人：人数 ≤20 每分钟 +1 分，9:00–23:00 生效）", defaultOff: true },
  { key: "truck_notice", label: "卡车规则定时播报" },
  { key: "meal_notice", label: "饭点提醒" },
  { key: "admin_leave", label: "管理员下线提醒" },
  { key: "switch_guard", label: "换边守卫" },
  { key: "weapon_ban", label: "禁止武器规则（地雷 / AMR 50 / 榴弹发射器）" },
  { key: "announce_kickban", label: "我们自己的踢出/封禁全服公告（关掉＝改用 NW 自带公告，避免重复播报）" }
];

/** 禁止武器名单的 key：单独渲染在最下面的输入框里（不混进「白名单 / 名单」区） */
export const BANNED_WEAPONS_KEY = "bannedWeapons";

const STYLE = [
  "body{font:14px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,'Noto Sans SC',sans-serif;margin:0;background:#0f1115;color:#e6e8eb}",
  "main{max-width:860px;margin:0 auto;padding:24px 20px 60px}",
  "h1{font-size:20px;margin:0 0 4px}",
  ".sub{color:#9aa4b2;margin:0 0 20px}",
  "a.top{color:#3b82f6;text-decoration:none}",
  "section{background:#161a21;border:1px solid #2a2f3a;border-radius:10px;padding:16px 18px;margin:0 0 18px}",
  "section > h2{font-size:15px;margin:0 0 12px}",
  ".hint{color:#9aa4b2;font-size:12px;margin:0 0 10px}",
  "textarea{display:block;width:100%;box-sizing:border-box;min-height:120px;padding:10px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#0b0e14;color:#e6e8eb;font:13px/1.7 ui-monospace,Menlo,Consolas,monospace;resize:vertical}",
  "textarea:focus{outline:none;border-color:#3b82f6}",
  ".row{display:flex;gap:8px;margin-top:10px;align-items:center}",
  /* 数字参数：一个板块里一行小输入框（不要大 textarea） */
  ".nums{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center}",
  ".numitem{color:#c3cbd6;font-size:13px;display:inline-flex;align-items:center;gap:6px}",
  ".num{width:72px;padding:5px 8px;border-radius:6px;border:1px solid #2a2f3a;background:#0b0e14;color:#e6e8eb;font:13px ui-monospace,Menlo,Consolas,monospace;text-align:right}",
  ".num:focus{outline:none;border-color:#3b82f6}",
  ".numsuffix{color:#6b7280;font-size:12px}",
  "button{padding:8px 16px;border-radius:8px;border:0;background:#3b82f6;color:#fff;font-size:13px;cursor:pointer}",
  "button:hover{background:#2563eb}",
  ".sw{display:flex;align-items:center;gap:14px;padding:11px 0;border-bottom:1px solid #1f242e}",
  ".sw:first-child{padding-top:2px}",
  ".sw:last-child{border-bottom:0;padding-bottom:2px}",
  ".sw .name{flex:1;min-width:0}",
  ".switch{position:relative;display:inline-block;width:44px;height:24px;flex:none}",
  ".switch input{position:absolute;opacity:0;width:0;height:0;margin:0}",
  ".slider{position:absolute;cursor:pointer;inset:0;background:#353b48;border-radius:24px;transition:.2s}",
  ".slider:before{content:'';position:absolute;height:18px;width:18px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s}",
  ".switch input:checked + .slider{background:#22c55e}",
  ".switch input:checked + .slider:before{transform:translateX(20px)}",
  ".listblock{margin:0 0 22px}",
  ".listblock:last-child{margin-bottom:0}",
  ".listblock h2{font-size:14px;margin:0 0 3px}",
  ".msg{position:fixed;top:14px;right:14px;z-index:10;background:#161a21;border:1px solid #2a2f3a;border-radius:8px;padding:8px 12px;font-size:13px;opacity:0;pointer-events:none;transition:.3s}",
  ".msg.show{opacity:1}",
  ".ralog{width:100%;border-collapse:collapse;font-size:12px;margin-top:10px}",
  ".ralog th,.ralog td{border-bottom:1px solid #23272f;padding:3px 6px;text-align:left;color:#cbd5e1;white-space:nowrap}",
  ".ralog th{color:#9aa4b2;font-weight:500}",
  ".rpage{margin-top:8px;font-size:12px;color:#9aa4b2}",
  ".pg{padding:3px 10px;font-size:12px;border-radius:6px}",
  ".pg:disabled{opacity:.4;cursor:default}",
  ".statsbar{margin-top:14px;font-size:12px;color:#9aa4b2;display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
  "#stat-canvas{display:block;margin-top:6px}"
].join("");

export function dashboardPage(token: string): Response {
  const script = `
window.__TOKEN__ = ${JSON.stringify(token || "")};
const TOKEN = window.__TOKEN__ || "";
const qs = TOKEN ? "?token=" + encodeURIComponent(TOKEN) : "";
function flash(t){const m=document.getElementById("msg");m.textContent=t;m.classList.add("show");setTimeout(function(){m.classList.remove("show")},1800);}
function esc(s){return String(s).replace(/[&<>]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;"}[c];});}
async function api(path, opts){const r=await fetch("/dashboard/api"+path+qs, Object.assign({headers:{"content-type":"application/json"}}, opts||{})); return await r.json();}
const LIST_META = ${JSON.stringify(LIST_META)};
const TEXT_META = ${JSON.stringify(TEXT_META)};
const NUM_META = ${JSON.stringify(NUM_META)};
const TICK_META = ${JSON.stringify(TICK_META)};
const NIGHT_META = ${JSON.stringify(NIGHT_META)};
const SWITCH_FLAGS = ${JSON.stringify(SWITCH_FLAGS)};
function renderSwitches(sw){
  document.getElementById("switches").innerHTML = SWITCH_FLAGS.map(function(s){
    return '<div class="sw"><label class="name">'+esc(s.label)+'</label>' +
      '<label class="switch"><input type="checkbox" data-key="'+s.key+'" '+(sw[s.key]?"checked":"")+' onchange="toggleSwitch(this)"><span class="slider"></span></label></div>';
  }).join("");
}
function renderLists(lists){
  document.getElementById("lists").innerHTML = LIST_META.map(function(m){
    var vals=(lists[m.key]||[]).join("\\n");
    return '<div class="listblock"><h2>'+esc(m.label)+'</h2><p class="hint">'+esc(m.hint)+'　<span id="cnt-'+m.key+'">'+(lists[m.key]||[]).length+'</span> 项</p>' +
      '<textarea id="tx-'+m.key+'">'+esc(vals)+'</textarea>' +
      '<div class="row"><button data-key="'+m.key+'" onclick="saveList(this)">保存</button></div></div>';
  }).join("");
}
function saveList(el){
  var key=el.getAttribute("data-key");
  var raw=document.getElementById("tx-"+key).value;
  // 「没空格的整句」类名单（如进服须知）用**换行**切，别再按空格/逗号切 —— 否则一句话会被拆成几十条；
  // 其余名单（steamId / 地区码）继续按空白/逗号/分号切，方便一行贴一堆。
  var meta=LIST_META.filter(function(m){return m.key===key;})[0]||{};
  var values=(meta.perLine ? raw.split(/\\r?\\n/) : raw.split(/[\\s,，;；]+/))
    .map(function(s){return s.trim();}).filter(Boolean);
  api("/lists/"+key, {method:"POST", body:JSON.stringify({values:values})}).then(function(r){
    if(r&&r.ok){flash("已保存 "+key+"（"+values.length+" 项）");var c=document.getElementById("cnt-"+key);if(c)c.textContent=values.length;}
    else flash("保存失败："+JSON.stringify(r));
  });
}
function renderTexts(texts,textNums){
  document.getElementById("texts").innerHTML = TEXT_META.map(function(m){
    var numHtml="";
    if(m.num){
      var nv=(textNums&&textNums[m.num.key]!==undefined&&textNums[m.num.key]!==null)?textNums[m.num.key]:m.num.fallback;
      numHtml=(m.num.hint?('<p class="hint">'+esc(m.num.hint)+'</p>'):"")+
        '<label class="numitem">'+esc(m.num.label)+
        '<input class="num" id="nm-'+m.num.key+'" value="'+esc(nv)+'" inputmode="numeric">'+
        '<span class="numsuffix">'+esc(m.num.suffix)+'</span></label>';
    }
    return '<div class="listblock"><h2>'+esc(m.label)+'</h2><p class="hint">'+esc(m.hint)+'</p>' +
      '<textarea id="tx-'+m.key+'">'+esc(texts&&texts[m.key]!==undefined&&texts[m.key]!==null?texts[m.key]:m.fallback)+'</textarea>' +
      numHtml +
      '<div class="row"><button data-key="'+m.key+'" onclick="saveText(this)">保存</button>' +
      '<button data-key="'+m.key+'" onclick="resetText(this)">恢复默认</button></div></div>';
  }).join("");
}
function saveText(el){
  var key=el.getAttribute("data-key");
  var value=document.getElementById("tx-"+key).value;
  var meta=TEXT_META.filter(function(m){return m.key===key;})[0]||{};
  var jobs=[api("/texts/"+key, {method:"POST", body:JSON.stringify({value:value})})];
  if(meta.num){
    var nel=document.getElementById("nm-"+meta.num.key);
    var nval=(nel?nel.value:"").trim();
    jobs.push(api("/texts/"+meta.num.key, {method:"POST", body:JSON.stringify({value:nval})}));
  }
  Promise.all(jobs).then(function(rs){
    var bad=rs.filter(function(r){return !r||!r.ok;});
    if(bad.length){flash("保存失败："+JSON.stringify(bad[0]));return;}
    var msg="已保存 "+key+(value.trim()?"":"（已清空 = 回退默认）");
    if(meta.num){
      var nel2=document.getElementById("nm-"+meta.num.key);
      var nv2=(nel2?nel2.value:"").trim();
      msg+="；"+meta.num.label+(nv2?(" "+nv2+" 分钟"):"已留空 = 关闭该功能");
    }
    flash(msg);
  });
}
function resetText(el){
  var key=el.getAttribute("data-key");
  var meta=TEXT_META.filter(function(m){return m.key===key;})[0]||{fallback:""};
  document.getElementById("tx-"+key).value=meta.fallback||"";
  if(meta.num){var nel=document.getElementById("nm-"+meta.num.key);if(nel)nel.value=meta.num.fallback||"";}
  saveText(el);
}
// 数字参数：一行小输入框（同一个板块里的 4 个，一次全部保存）
function renderNums(nums){
  document.getElementById("nums").innerHTML = NUM_META.map(function(m){
    var v=(nums&&nums[m.key]!==undefined&&nums[m.key]!==null)?nums[m.key]:m.fallback;
    return '<label class="numitem">'+esc(m.label)+
      '<input class="num" id="nm-'+m.key+'" value="'+esc(v)+'" inputmode="numeric">'+
      (m.suffix?'<span class="numsuffix">'+esc(m.suffix)+'</span>':'')+'</label>';
  }).join("") + '<button onclick="saveNums()">保存</button>';
}
function saveNums(){
  var keys=NUM_META.map(function(m){return m.key;});
  Promise.all(keys.map(function(k){
    var el=document.getElementById("nm-"+k);
    return api("/texts/"+k, {method:"POST", body:JSON.stringify({value:(el?el.value:"").trim()})});
  })).then(function(rs){
    var bad=rs.filter(function(r){return !r||!r.ok;});
    flash(bad.length?("部分保存失败："+JSON.stringify(bad[0])):"已保存预留位自动调整参数");
  });
}
// 对局计分间隔（Tick）时段表：每段「从 X 点起，Y 秒」，6 个数字一次全部保存
function renderTick(nums){
  document.getElementById("ticks").innerHTML = TICK_META.map(function(m){
    var h=(nums&&nums[m.hourKey]!==undefined&&nums[m.hourKey]!==null)?nums[m.hourKey]:m.defHour;
    var s=(nums&&nums[m.secKey]!==undefined&&nums[m.secKey]!==null)?nums[m.secKey]:m.defSec;
    return '<label class="numitem">从 <input class="num" id="tk-'+m.hourKey+'" value="'+esc(h)+'" inputmode="numeric"> 点起，'+
      '<input class="num" id="tk-'+m.secKey+'" value="'+esc(s)+'" inputmode="numeric"> 秒</label>';
  }).join("") + '<button onclick="saveTick()">保存</button>';
}
function saveTick(){
  var keys=[]; TICK_META.forEach(function(m){keys.push(m.hourKey);keys.push(m.secKey);});
  Promise.all(keys.map(function(k){
    var el=document.getElementById("tk-"+k);
    return api("/texts/"+k, {method:"POST", body:JSON.stringify({value:(el?el.value:"").trim()})});
  })).then(function(rs){
    var bad=rs.filter(function(r){return !r||!r.ok;});
    flash(bad.length?("部分保存失败："+JSON.stringify(bad[0])):"已保存对局计分间隔时段表");
  });
}
// 夜间模式：关闭时刻 / 打开时刻（北京时间 HH:MM）+ 到点后的宽限分钟
function renderNight(nums){
  document.getElementById("nights").innerHTML = NIGHT_META.map(function(m){
    var v=(nums&&nums[m.key]!==undefined&&nums[m.key]!==null)?nums[m.key]:m.fallback;
    return '<label class="numitem">'+esc(m.label)+
      '<input class="num" id="ng-'+m.key+'" value="'+esc(v)+'" style="width:'+(m.numeric?56:62)+'px"'+(m.numeric?' inputmode="numeric"':'')+'>'+
      (m.suffix?'<span class="numsuffix">'+esc(m.suffix)+'</span>':'')+'</label>';
  }).join("") + '<button onclick="saveNight()">保存</button>';
}
function saveNight(){
  Promise.all(NIGHT_META.map(function(m){
    var el=document.getElementById("ng-"+m.key);
    return api("/texts/"+m.key, {method:"POST", body:JSON.stringify({value:(el?el.value:"").trim()})});
  })).then(function(rs){
    var bad=rs.filter(function(r){return !r||!r.ok;});
    flash(bad.length?("部分保存失败："+JSON.stringify(bad[0])):"已保存夜间模式时间");
  });
}
function toggleSwitch(el){
  var key=el.getAttribute("data-key");
  api("/switches/"+key, {method:"POST", body:JSON.stringify({value:el.checked?"1":"0"})}).then(function(r){
    if(r&&r.ok)flash("已"+(el.checked?"开启":"关闭")+" "+key); else flash("失败："+JSON.stringify(r));
  });
}
api("", {method:"GET"}).then(function(st){
  if(!st||!st.lists){document.getElementById("switches").textContent="加载失败（检查 token）";document.getElementById("lists").textContent="";document.getElementById("reserved").textContent="";document.getElementById("tx-${BANNED_WEAPONS_KEY}").textContent="";return;}
  renderSwitches(st.switches); renderLists(st.lists); renderTexts(st.texts||{}, st.textNums||{}); renderNums(st.nums||{}); renderTick(st.nums||{}); renderNight(st.nums||{}); renderReserved(st.reservedValid||[]); renderBannedWeapons(st.lists["${BANNED_WEAPONS_KEY}"]||[]); renderAutoLast(st.reservedAutoLast); renderRalog(st.reservedAutoLog||[], st.reservedAutoLogPage, st.reservedAutoLogTotal, st.reservedAutoLogPerPage); renderStats((st.reservedAutoStats||{}).cells||[], (st.reservedAutoStats||{}).days);
});
// 快照里的 at 存的是 UTC ISO 串（\`...Z\`）；面板一律显示**北京时间（UTC+8）**。
// 存储不动（UTC 是唯一无歧义的），只在渲染时换算。
function bj(s){
  if(!s) return "";
  var t=Date.parse(s);
  if(!isFinite(t)) return String(s);
  var d=new Date(t+8*3600*1000);
  function p(n){return (n<10?"0":"")+n;}
  return d.getUTCFullYear()+"-"+p(d.getUTCMonth()+1)+"-"+p(d.getUTCDate())+" "+p(d.getUTCHours())+":"+p(d.getUTCMinutes())+":"+p(d.getUTCSeconds());
}
function renderAutoLast(raw){
  var el=document.getElementById("auto-last");
  if(!el) return;
  var o=null; try{ o=raw?JSON.parse(raw):null; }catch(e){ o=null; }
  if(!o){ el.innerHTML='<p class="hint">还没有调整记录（开关打开后，第一次到达检测间隔才会有）。</p>'; return; }
  if(o.blocked){
    el.innerHTML='<p class="hint">上次<b>没调</b>（'+esc(o.blocked)+'）：<b>'+esc(bj(o.at))+'</b>（北京时间）　在线 <b>'+o.online+'</b> 人　预留 <b>'+o.from+'</b> 人'+(o.used!==undefined?'　在用 <b>'+o.used+'</b>　空着 <b>'+o.idle+'</b>（目标 '+o.want+'）':'')+(o.reason?'　·　'+esc(o.reason):'')+'</p>';
    return;
  }
  if(o.corrected){
    el.innerHTML='<p class="hint">上次<b>把超界的值拉回区间</b>（'+esc(o.corrected)+'）：<b>'+esc(bj(o.at))+'</b>（北京时间）　在线 <b>'+o.online+'</b> 人　'+
      '预留位上限 <b>'+o.from+'</b> → <b>'+o.to+'</b>'+(o.reason?'　·　'+esc(o.reason):'')+'</p>';
    return;
  }
  el.innerHTML='<p class="hint">上次调整：<b>'+esc(bj(o.at))+'</b>（北京时间）　在线 <b>'+o.online+'</b> 人　预留位上限 <b>'+o.from+'</b> → <b>'+o.to+'</b>'+
    '（'+((o.delta>0)?"+":"")+o.delta+'）'+(o.used!==undefined?'　在用 <b>'+o.used+'</b>　空着 <b>'+o.idle+'</b>（目标 '+o.want+'）':'')+(o.reason?'　·　'+esc(o.reason):'')+'</p>';
}
// 观测历史（每页 10 条，**翻页就在这个板块里**，不是整页翻）
function renderRalog(rows, page, total, perPage){
  var el=document.getElementById("ralog"); if(!el) return;
  page=page||1; perPage=perPage||10; total=total||0;
  var pages=Math.max(1, Math.ceil(total/perPage));
  var h='<table class="ralog"><tr><th>时间（北京）</th><th>在线 A</th><th>预留 R</th><th>在用 U</th><th>空着 W</th><th>目标</th><th>动作</th><th>原因</th></tr>';
  if(!rows||!rows.length){
    h+='<tr><td colspan="8">还没有观测记录</td></tr>';
  }else{
    rows.forEach(function(r){
      var act=r.delta>0?'+1':(r.delta<0?'−1':'不动');
      h+='<tr><td>'+esc(bj(r.minute))+'</td><td>'+r.online+'</td><td>'+r.reserved+'</td><td>'+r.used+'</td><td>'+r.idle+'</td><td>'+r.want+'</td><td>'+act+'</td><td>'+esc(r.reason||'')+'</td></tr>';
    });
  }
  h+='</table>';
  h+='<div class="rpage">共 <b>'+total+'</b> 条（保留 30 天）　'+
     '<button class="pg"'+(page<=1?' disabled':'')+' onclick="gotoRalogPage('+(page-1)+')">← 上一页</button>　'+
     '第 <b>'+page+'</b> / '+pages+' 页　'+
     '<button class="pg"'+(page>=pages?' disabled':'')+' onclick="gotoRalogPage('+(page+1)+')">下一页 →</button></div>';
  el.innerHTML=h;
}
function gotoRalogPage(n){
  if(!(n>0)) return;
  fetch("/dashboard/api?token="+encodeURIComponent(TOKEN)+"&ralogPage="+n)
    .then(function(r){return r.json();})
    .then(function(st){
      if(!st) return;
      renderRalog(st.reservedAutoLog||[], st.reservedAutoLogPage, st.reservedAutoLogTotal, st.reservedAutoLogPerPage);
    });
}
// ---- 「星期 × 小时」分布热力图（抄 NW insights 的 "When the servers are busy"，值 = 平均预留位 R）----
var STATS_DAYS = 7;
var statsCells = [];
var WD_NAMES = {1:"周一",2:"周二",3:"周三",4:"周四",5:"周五",6:"周六",0:"周日"};
function renderStats(cells, days){
  var el=document.getElementById("stats"); if(!el) return;
  statsCells = cells||[]; if(days) STATS_DAYS = days;
  el.innerHTML='<div class="statsbar">最近 <input class="num" id="stat-days" value="'+STATS_DAYS+'" inputmode="numeric" style="width:52px"> 天'+
    '　<button onclick="reloadStats()">刷新</button>'+
    '　<span class="numsuffix" id="stat-tip">鼠标移到格子上看详情</span></div>'+
    '<canvas id="stat-canvas" style="width:100%;height:220px"></canvas>'+
    '<div class="hint" id="stat-legend"></div>';
  var cv=document.getElementById("stat-canvas");
  if(cv) cv.addEventListener("mousemove", statsHover);
  drawStats();
}
function reloadStats(){
  var d=document.getElementById("stat-days");
  var n=Math.max(1,Math.min(90,parseInt((d&&d.value)||"7",10)||7));
  fetch("/dashboard/api?token="+encodeURIComponent(TOKEN)+"&statsDays="+n)
    .then(function(r){return r.json();})
    .then(function(st){
      if(!st||!st.reservedAutoStats) return;
      renderStats(st.reservedAutoStats.cells||[], st.reservedAutoStats.days);
    });
}
function statsColor(v,min,max){
  if(!isFinite(v)) return "#171b22";
  var t=max>min?(v-min)/(max-min):0.5;
  return "rgb("+Math.round(38+t*205)+","+Math.round(86+t*80)+","+Math.round(170-t*150)+")";
}
function drawStats(){
  var cv=document.getElementById("stat-canvas"); var lg=document.getElementById("stat-legend"); if(!cv) return;
  var rows=[1,2,3,4,5], padL=46, padT=16, padR=10, padB=22, H=220;
  var map={}, max=-1e9, min=1e9, n=0;
  statsCells.forEach(function(c){
    if(!c.samples) return;
    map[c.weekday+"_"+c.hour]={avgR:Number(c.avgR),avgA:Number(c.avgA),maxA:Number(c.maxA),samples:Number(c.samples)};
    if(Number(c.avgR)>max) max=Number(c.avgR);
    if(Number(c.avgR)<min) min=Number(c.avgR);
    n+=Number(c.samples);
  });
  if(!n){
    cv.style.display="none";
    if(lg) lg.textContent="还没有样本 —— 观测表刚开始记，攒几天就有图了。";
    return;
  }
  cv.style.display="";
  var dpr=window.devicePixelRatio||1, W=cv.clientWidth||640;
  cv.width=W*dpr; cv.height=H*dpr;
  var g=cv.getContext("2d");
  g.setTransform(dpr,0,0,dpr,0,0); g.clearRect(0,0,W,H);
  var gw=(W-padL-padR)/24, gh=(H-padT-padB)/rows.length;
  rows.forEach(function(w,ri){
    for(var h=0;h<24;h++){
      var c=map[w+"_"+h], x=padL+h*gw, y=padT+ri*gh;
      g.fillStyle=c?statsColor(c.avgR,min,max):"#171b22";
      g.fillRect(x+0.5,y+0.5,gw-1,gh-1);
    }
  });
  g.fillStyle="#9aa4b2"; g.font="11px system-ui,-apple-system,sans-serif";
  rows.forEach(function(w,ri){ g.fillText(WD_NAMES[w], 8, padT+ri*gh+gh/2+4); });
  for(var hh=0;hh<24;hh+=2) g.fillText((hh<10?"0":"")+hh, padL+hh*gw+1, H-7);
  if(lg) lg.textContent="颜色 = 该「星期 × 小时」的**平均预留位 R**（"+min.toFixed(1)+" ~ "+max.toFixed(1)+"，共 "+n+" 个样本，北京时间）。";
}
function statsHover(ev){
  var cv=document.getElementById("stat-canvas"); if(!cv) return;
  var tip=document.getElementById("stat-tip"); if(!tip) return;
  var rect=cv.getBoundingClientRect(), padL=46, padT=16, padR=10, padB=22, H=220;
  var gw=(rect.width-padL-padR)/24, gh=(H-padT-padB)/5;
  var h=Math.floor((ev.clientX-rect.left-padL)/gw), ri=Math.floor((ev.clientY-rect.top-padT)/gh);
  if(h<0||h>23||ri<0||ri>4){ tip.textContent="鼠标移到格子上看详情"; return; }
  var w=[1,2,3,4,5][ri], c=null;
  statsCells.forEach(function(k){ if(k.weekday===w&&k.hour===h&&k.samples) c=k; });
  tip.textContent = c
    ? (WD_NAMES[w]+" "+h+" 点：平均预留位 "+Number(c.avgR).toFixed(1)+"　平均人数 "+Number(c.avgA).toFixed(0)+"　峰值 "+c.maxA+"　"+c.samples+" 个样本")
    : (WD_NAMES[w]+" "+h+" 点：无样本");
}
// 手动刷新「上次调整」这一行：只重取快照，**不动**你正在编辑的输入框（免得覆盖未保存的内容）
function refreshAutoLast(){
  var el=document.getElementById("auto-last");
  if(el) el.innerHTML='<p class="hint">刷新中…</p>';
  api("", {method:"GET"}).then(function(st){
    if(!st){ if(el) el.innerHTML='<p class="hint">刷新失败（检查 token / 网络）</p>'; flash("刷新失败"); return; }
    renderAutoLast(st.reservedAutoLast);
    renderRalog(st.reservedAutoLog||[], st.reservedAutoLogPage, st.reservedAutoLogTotal, st.reservedAutoLogPerPage);
    renderStats((st.reservedAutoStats||{}).cells||[], (st.reservedAutoStats||{}).days);
    flash("已刷新");
  });
}
function renderBannedWeapons(vals){
  var el=document.getElementById("tx-${BANNED_WEAPONS_KEY}");
  if(el) el.value=(vals||[]).join("\\n");
  var c=document.getElementById("cnt-${BANNED_WEAPONS_KEY}");
  if(c) c.textContent=(vals||[]).length;
}
function renderReserved(ids){
  document.getElementById("reserved").innerHTML =
    '<p class="hint">共 <b>'+ids.length+'</b> 人（cron 每分钟从 Nightwatch 拉取，只读）</p>' +
    '<textarea readonly>'+esc(ids.join("\\n"))+'</textarea>';
}
`;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>后台面板</title><style>${STYLE}</style></head>
<body><main>
<h1>Wardogs 后台面板</h1>
<p class="sub"><a class="top" href="/friends${token ? "?token=" + encodeURIComponent(token) : ""}">→ 部队好友排查</a>　·　<a class="top" href="/cash${token ? "?token=" + encodeURIComponent(token) : ""}">→ 对局赚钱榜</a>　·　改动写入 D1，约 1 分钟内对在跑的功能生效</p>
<section><h2>功能开关</h2><div id="switches">加载中…</div></section>
<section><h2>白名单 / 名单</h2><p class="hint">🎁 <b>赞助商</b>（VIP / 赞助商两个名单）和<b>当前有有效预留位</b>的人<b>默认豁免所有检测</b>（业力 / VAC / Steam 风险 / 换边），不用往下面重复加。</p><div id="lists">加载中…</div></section>
<section><h2>文案（可随时改，留空 = 用代码里的默认值）</h2><div id="texts">加载中…</div></section>
<section><h2>预留位数量自动调整</h2>
<p class="hint">调的是 <b>W = 空着的预留位</b>（<code>W = 当前预留位 R − 在线且持卡的 U</code>）。每 X 分钟看一次，<b>每轮只动 1 个</b>：<br>
<b>W &gt; 目标</b> → 预留位 <b>−1</b>（空着的太多，收回给普通玩家）；<b>W &lt; 目标</b> → <b>+1</b>（快用满了，多留点）；相等不动。<br>
<b>人够/太多</b>（A ≥ Y）时目标临时变成「目标 + 额外」，也就是多留几个压一压普通玩家，<b>涨到那儿就停</b>。<br>
算出来 <b>超出下限/上限就整体不动</b>（不夹到边界）。开关在下面「功能开关」里。</p>
<div class="nums" id="nums">加载中…</div>
<div class="row"><div id="auto-last" style="flex:1"></div><button onclick="refreshAutoLast()">刷新</button></div>
<div id="ralog">加载中…</div>
<div id="stats">加载中…</div>
</section>
<section><h2>对局计分间隔（Tick）自动切换</h2>
<p class="hint">按北京时间自动改 NW 的 <code>scorePeriod</code>（两次计分之间隔多少秒，NW 允许 18~30）。每段从「起点小时」生效到下一段的起点小时（最后一段绕到次日 0 点）。开关在下面「功能开关」里。</p>
<div class="nums" id="ticks">加载中…</div>
</section>
<section><h2>低客流模式（时间 + 人数）</h2>
<p class="hint">条件（<b>任一命中</b>）：① 时间窗 <code>[开始, 结束)</code>（北京时间，可跨零点）；② <b>任何时候</b>在线人数 &lt; 阈值。<br>
命中后切<b>低客流设置</b>：<b>开</b> Steam 风险「区域黑名单（真封禁）」，<b>关</b> 等级过低 / 账号私密 / 未创建资料页 / VAC+游戏封禁，并<b>关</b> NW「High Ping Kick」；条件都消失自动恢复<b>正常设置</b>（反过来）。<br>
<b>状态对账</b>：每分钟算一次该是哪套，和上一套不一样才动手（漏跑/失败下一分钟自动补）。开关在下面「功能开关」里。</p>
<div class="nums" id="nights">加载中…</div>
</section>
<section><h2>有效预留位（只读）</h2><div id="reserved">加载中…</div></section>
<section><h2>禁止武器名单（命中即封禁）</h2>
<p class="hint">填 <code>cause</code> 关键字（子串匹配、忽略大小写），一行一个或空格分隔。命中即封禁使用者（<b>不受满人限制</b>）。留空 = 回退到代码里的默认名单。<br>
已知 tag：<code>atmine</code>=地雷 · <code>sr_04</code>=AMR 50 · <code>mmgl</code>=MGL-40 榴弹发射器</p>
<textarea id="tx-${BANNED_WEAPONS_KEY}"></textarea>
<div class="row"><button data-key="${BANNED_WEAPONS_KEY}" onclick="saveList(this)">保存</button><span class="hint">当前 <b id="cnt-${BANNED_WEAPONS_KEY}">0</b> 项</span></div>
</section>
<div class="msg" id="msg"></div>
</main><script>${script}</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function dashboardApi(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

  if (request.method === "GET" && (path === "/dashboard/api" || path === "/dashboard/api/")) {
    await db.refreshSettings(env.DB);
    const lists: Record<string, string[]> = {};
    for (const m of LIST_META) lists[m.key] = db.getList(m.key);
    // 禁止武器名单单独渲染在最下面，但仍走同一套 lists 读写接口
    lists[BANNED_WEAPONS_KEY] = db.getList(BANNED_WEAPONS_KEY);
    // 默认开：未设置或非 "0" 即开；defaultOff 的开关未设置 = 关（只有显式 "1" 才开）
    const switches: Record<string, boolean> = {};
    for (const s of SWITCH_FLAGS) {
      const v = await db.getFlag(env.DB, s.key);
      switches[s.key] = v === null ? !s.defaultOff : v !== "0";
    }
    // 文本类：D1 里没有就回显 config 默认值（面板上直接看到当前生效文案，改完保存即覆盖）
    const texts: Record<string, string> = {};
    for (const t of TEXT_META) {
      const v = await db.getSetting(env.DB, t.key);
      texts[t.key] = v && v.trim() ? v : t.fallback;
    }
    // 文本附属的数字参数（如卡车播报间隔）：**原样回显** —— 存了空串就显示空（= 关闭该功能），
    // 不能像上面那样回退默认值，否则用户在面板上看到 12 分钟、实际功能却是关的
    const textNums: Record<string, string> = {};
    for (const t of TEXT_META) {
      if (!t.num) continue;
      const v = await db.getSetting(env.DB, t.num.key);
      textNums[t.num.key] = v === null ? t.num.fallback : v;
    }
    // 数字/时刻类（预留位自动调整 + 对局计分间隔 + 夜间模式时间）：同样读 settings，没有就回显默认值
    const nums: Record<string, string> = {};
    for (const n of [...NUM_META, ...TICK_KEYS, ...NIGHT_META]) {
      const v = await db.getSetting(env.DB, n.key);
      nums[n.key] = v && v.trim() ? v : n.fallback;
    }
    // 预留位自动调整的「上次结果」快照 + 观测历史（分页，每页 10 条）
    const autoLast = await db.getFlag(env.DB, "reserved_auto_last");
    const perPage = 10;
    const pageWant = Number(url.searchParams.get("ralogPage") || "1");
    const total = await db.countReservedAutoLog(env.DB);
    const pages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(pages, Math.max(1, Number.isFinite(pageWant) ? Math.floor(pageWant) : 1));
    const reservedAutoLog = await db.recentReservedAutoLog(env.DB, perPage, (page - 1) * perPage);
    // 「星期 × 小时」的分布热力图（最近 N 天，默认 7）
    const statsWant = Number(url.searchParams.get("statsDays") || "7");
    const statsDays = Math.min(90, Math.max(1, Number.isFinite(statsWant) ? Math.floor(statsWant) : 7));
    const statsCells = await db.reservedAutoStatsByHour(env.DB, statsDays);
    return json({
      lists,
      switches,
      texts,
      textNums,
      nums,
      reservedValid: db.getReservedValid(),
      reservedAutoLast: autoLast ?? "",
      reservedAutoLog,
      reservedAutoLogPage: page,
      reservedAutoLogTotal: total,
      reservedAutoLogPerPage: perPage,
      reservedAutoStats: { days: statsDays, cells: statsCells }
    });
  }

  if (request.method === "POST") {
    // ⚠️ key 里**允许数字**（`tick_h1` / `tick_s2` 这类）—— 只写 `[A-Za-z_]` 会把它们判成 bad path（2026-10-20 踩过）
    const m = path.match(/^\/dashboard\/api\/(lists|switches|texts)\/([A-Za-z0-9_]+)$/);
    if (!m) return json({ error: "bad path" }, 400);
    const [, kind, key] = m;
    const body = (await request.json().catch(() => null)) as { values?: unknown; value?: unknown } | null;
    if (!body || typeof body !== "object") return json({ error: "bad body" }, 400);

    if (kind === "lists") {
      // 去重（防人为重复项）：存进 D1 前先按值去重
      const values = Array.isArray(body.values)
        ? [...new Set(body.values.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      await db.setSetting(env.DB, key, JSON.stringify(values));
      return json({ ok: true, key, count: values.length });
    }
    if (kind === "texts") {
      // 文本/数字都存这里（原样保存，可含换行）；空串 = 回退 config 默认值
      const text = String(body.value ?? "");
      const known = [
        ...TEXT_META.map((t) => t.key),
        ...TEXT_META.filter((t) => t.num).map((t) => t.num!.key),
        ...NUM_META.map((n) => n.key),
        ...TICK_KEYS.map((k) => k.key),
        ...NIGHT_META.map((n) => n.key)
      ];
      if (!known.includes(key)) return json({ error: "unknown text key" }, 400);
      await db.setSetting(env.DB, key, text);
      return json({ ok: true, key, length: text.length });
    }
    const value = body.value === "0" ? "0" : "1";
    await db.setFlag(env.DB, key, value);
    return json({ ok: true, key, value });
  }

  return json({ error: "method not allowed" }, 405);
}
