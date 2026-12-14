(() => {
"use strict";
/* ============ configuration ============ */
const TICK_MS = 500, DT = TICK_MS / 1000, MAX_DEPTH = 7.5;
const BASE_IN = 0.24, PEAK_IN = 2.45, RECEDE_IN = 0.45;
const DRY = 10.0;
const FLOOD_TAKEOVER = 100.0;  // when the basin overtops, the PLC forcibly takes control back
const M3_PER_PCT = 2.45;       // basin volume per 1% (derived from the pump L/s ↔ %/s ratings)
// Recovery tuning — defaults follow the spec. Raise S5_GATE (e.g. 40) for faster recovery.
const CFG = { S5_GATE: 15, S5_EXIT: 45 };

const PUMPS = [
  {name:"Alpha",   lps:1200, rate:0.50},
  {name:"Bravo",   lps:1200, rate:0.50},
  {name:"Charlie", lps:1500, rate:0.60},
  {name:"Delta",   lps:1500, rate:0.60},
];
const STATES = {
  1:{key:"S1",name:"NORMAL",   pumps:0, gate:15,          cls:"c-ok",   nc:"#10b981", desc:"Baseline · no pumps · gate 15%"},
  2:{key:"S2",name:"THRESHOLD",pumps:1, gate:40,          cls:"c-warn", nc:"#f59e0b", desc:"Warning · lead pump · gate 40%"},
  3:{key:"S3",name:"ACTUATION",pumps:4, gate:85,          cls:"c-crit", nc:"#ef4444", desc:"Critical · all pumps · gate 85%"},
  4:{key:"S4",name:"DISPATCH", pumps:4, gate:85,          cls:"c-crit", nc:"#ef4444", desc:"Human response · auto-SMS"},
  5:{key:"S5",name:"RECOVERY", pumps:0, gate:CFG.S5_GATE, cls:"c-info", nc:"#38bdf8", desc:`Reset · no pumps · gate ${CFG.S5_GATE}%`},
};
const RULES = {
  1:[{to:2,txt:"water > 80%",up:1}],
  2:[{to:3,txt:"water > 85%",up:1},{to:1,txt:"water ≤ 75%",up:0}],
  3:[{to:4,txt:"water ≥ 90%",up:1},{to:5,txt:"water < 50%",up:0}],
  4:[{to:5,txt:"water < 50%",up:0}],
  5:[{to:1,txt:`water ≤ ${CFG.S5_EXIT}%`,up:0}],
};
const CODE = {
1:`// S1: NORMAL — baseline hold
if (state == S1) {
  pumps.on(0);
  gate.set(15);
  if (water > 80) goto(S2);
}`,
2:`// S2: THRESHOLD — lead pump
if (state == S2) {
  pumps.on(1);   // Alpha lead
  gate.set(40);
  if (water > 85)       goto(S3);
  else if (water <= 75) goto(S1);
}`,
3:`// S3: ACTUATION — full mitigation
if (state == S3) {
  pumps.on(4);
  gate.set(85);
  if (water >= 90)     goto(S4);
  else if (water < 50) goto(S5);
}`,
4:`// S4: DISPATCH — human response
if (state == S4) {
  pumps.on(4);
  gate.set(85);
  if (alert.armed) sms.send(team);
  if (water < 50) goto(S5);
}`,
5:`// S5: RECOVERY — post-event reset
if (state == S5) {
  pumps.on(0);
  gate.set(${CFG.S5_GATE});
  if (water <= ${CFG.S5_EXIT}) goto(S1);
}`};
const SEV = {ok:"#10b981",warn:"#f59e0b",crit:"#ef4444",info:"#38bdf8"};

/* ============ simulation state ============ */
const S = {};
const HIST = [], MAXH = 240;
const V = {water:42, gate:15};            // smoothed *display* values (animated every frame)
const drag = {scrub:false, gate:false};   // true only while a finger is on that slider
let autoAlert = false;
let backendMode = false;

function freshState(){
  Object.assign(S,{
    water:42.0, gate:15, pumps:[false,false,false,false],
    state:1, manual:false, plc:true,
    storm:false, stormTick:0,
    inflow:BASE_IN, outflow:BASE_IN, pumpFlow:0, net:0,
    alertLatched:false, tripLogged:false,
    spill:0, spillRate:0, flood:false, takeoverLatched:false
  });
  HIST.length=0;
}
freshState();

/* ============ helpers ============ */
const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2,"0");
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const depth = p => p/100*MAX_DEPTH;
const activePumps = () => S.pumps.filter(Boolean).length;
const pumpLps = () => PUMPS.reduce((a,p,i)=>a+(S.pumps[i]?p.lps:0),0);
const calcOut = (g,w) => (g/100)*1.60*(0.5 + w/84.0);
const calcPumpRate = () => PUMPS.reduce((a,p,i)=>a+(S.pumps[i]?p.rate:0),0);
const buzz = p => { try{ navigator.vibrate && navigator.vibrate(p); }catch(_){} };
const setSw = (el,on) => { el.classList.toggle("on",on); el.setAttribute("aria-checked",String(on)); };
const setFill = el => el.style.setProperty("--p",((el.value-el.min)/(el.max-el.min)*100)+"%");
const ls = fn => { try{return fn()}catch(_){return null} };

let toastT;
function toast(msg){
  const t=$("toast"); t.textContent=msg; t.classList.add("show");
  clearTimeout(toastT); toastT=setTimeout(()=>t.classList.remove("show"),2400);
}

/* ============ audit log ============ */
const LOG = [];
const logIds = new Set();
let logFilter="all";
const FMAP = {alerts:["c","w"],manual:["m"],system:["o","i"]};
function fmtTime(iso){
  const d=iso?new Date(iso):new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function log(msg,type="i",meta=null){
  if(meta?.id!=null){
    if(logIds.has(meta.id)) return;
    logIds.add(meta.id);
  }
  LOG.unshift({id:meta?.id??null,t:fmtTime(meta?.created_at),msg,type,src:meta?.source||null});
  if(LOG.length>200) LOG.pop();
  renderLog();
}
function renderLog(){
  const rows=LOG.filter(l=>logFilter==="all"||FMAP[logFilter].includes(l.type));
  $("log").innerHTML = rows.map(l=>`<div class="${l.type}"><time>${l.t}</time><span>${l.msg.replace(/</g,"&lt;")}</span>${l.src?`<em class="logsrc">${l.src}</em>`:""}</div>`).join("") || `<div class="empty">No events yet</div>`;
}

/* ============ controller (local fallback when backend is offline) ============ */
function applySetpoints(n){
  const st=STATES[n];
  S.gate = st.gate;
  PUMPS.forEach((p,i)=>{ S.pumps[i] = (i < st.pumps) && S.water > DRY; });
}
function setState(n){
  if(n===S.state) return;
  const from=STATES[S.state].key;
  S.state=n;
  const type = n>=3 && n<5 ? "c" : (n===2?"w":(n===1?"o":"m"));
  log(`State ${from} → ${STATES[n].key}: ${STATES[n].name} at ${S.water.toFixed(1)}%`,type);
  if(n===3||n===4) buzz([120,60,120]);
}
function nextState(){
  const w=S.water;
  switch(S.state){
    case 1: if(w>80) return 2; break;
    case 2: if(w>85) return 3; if(w<=75) return 1; break;
    case 3: if(w>=90) return 4; if(w<50) return 5; break;
    case 4: if(w<50) return 5; break;
    case 5: if(w<=CFG.S5_EXIT) return 1; break;
  }
  return S.state;
}

/* storm profile */
const RAMP=6, PEAK=22, TAPER=10, RECEDE=40;
function stormInflow(t){
  if(t<RAMP) return BASE_IN + (PEAK_IN-BASE_IN)*((t+1)/RAMP);
  if(t<RAMP+PEAK) return PEAK_IN;
  if(t<RAMP+PEAK+TAPER) return PEAK_IN - (PEAK_IN-RECEDE_IN)*((t-RAMP-PEAK+1)/TAPER);
  if(t<RAMP+PEAK+TAPER+RECEDE) return RECEDE_IN;
  return null;
}

/* ============ physics tick (500 ms local fallback) ============ */
function tick(){
  if(backendMode) return;
  let inflow = BASE_IN;
  if(S.storm){
    const v = stormInflow(S.stormTick++);
    if(v===null){ S.storm=false; S.stormTick=0; log("Storm simulation ended — base stream restored","o"); }
    else inflow=v;
  }
  S.inflow=inflow;
  S.outflow = calcOut(S.gate,S.water);
  S.pumpFlow = calcPumpRate();
  S.net = inflow - S.outflow - S.pumpFlow;
  let nw = S.water + S.net*DT;
  S.spillRate = 0;
  if(nw>100){ S.spillRate=(nw-100)/DT; S.spill+=(nw-100); nw=100; }   // excess overtops the rim
  S.water = clamp(nw, 0, 100);

  // hardware dry-run interlock — always active
  if(S.water<=DRY){
    if(activePumps()>0){
      S.pumps=[false,false,false,false];
      if(!S.tripLogged){ log(`DRY-RUN INTERLOCK: all pumps tripped OFF at ${S.water.toFixed(1)}%`,"c"); toast("Dry-run interlock stopped all pumps"); buzz(200); S.tripLogged=true; }
    }
  } else S.tripLogged=false;

  // flood-risk takeover: the PLC releases any manual override / offline state and resumes control
  if(S.water>=FLOOD_TAKEOVER && !S.takeoverLatched){
    S.takeoverLatched=true;
    if(S.manual||!S.plc){
      S.manual=false; S.plc=true;
      log(`FLOODING — manual override released, Auto-PLC took control (level ${S.water.toFixed(1)}%)`,"c");
      toast("FLOODING — Auto-PLC took control"); buzz([200,80,200]);
    }
  }
  if(S.water<=90) S.takeoverLatched=false;

  // flood event detection (overtopping)
  if(S.spillRate>0 && !S.flood){
    S.flood=true;
    log(`FLOODING: basin overtopping at ${S.water.toFixed(1)}% — alert authorities & citizens`,"c");
    toast("FLOODING — alert authorities & citizens"); buzz([300,100,300,100,300]); showModal(true);
  }
  if(S.flood && S.water<95){
    S.flood=false;
    log(`Flood subsided — est. ${(S.spill*M3_PER_PCT).toFixed(1)} m³ spilled in total`,"o"); showModal(false);
  }

  // state evaluation is always live; actuation only when PLC online and no override
  const ns=nextState();
  if(ns!==S.state) setState(ns);
  if(S.plc && !S.manual) applySetpoints(S.state);

  // auto alert
  if(S.water>90 && !S.alertLatched && autoAlert){
    S.alertLatched=true;
    log(`Auto-alert: water ${S.water.toFixed(1)}% is above 90% — launching SMS`,"c");
    if(!$("fPhone").value.trim()) toast("Auto-alert: add a phone number in Controls");
    else launchSms(true);
  }
  if(S.water<=85) S.alertLatched=false;

  HIST.push(S.water); if(HIST.length>MAXH) HIST.shift();
  render();
}

/* ============ messaging ============ */
function modeText(){
  if(!S.plc) return "AUTO-PLC OFFLINE (HOLD LAST STATE)";
  if(S.manual) return "MANUAL OVERRIDE";
  return "AUTO-PLC CLOSED-LOOP";
}
function buildMsg(){
  const name=$("fName").value.trim();
  return `HYDROGUARD ALERT — Sector-04 Storm Basin${name?`\nTo: ${name}`:""}\nWater level: ${S.water.toFixed(1)}% (${depth(S.water).toFixed(2)} m of ${MAX_DEPTH} m)\nActive pumps: ${activePumps()}/4\nSpillway opening: ${Math.round(S.gate)}%\nState: ${STATES[S.state].key} ${STATES[S.state].name}\nMode: ${modeText()}${S.flood?"\nFLOOD: basin overtopping":""}`;
}
const num = id => $(id).value.replace(/[^\d+]/g,"");
// Normalise Pakistani local mobiles (03xx…) to +92 and drop duplicates
const normNum = x => { x=x.replace(/[^\d+]/g,""); return /^03\d{9}$/.test(x) ? "+92"+x.slice(1) : x; };
const splitNums = s => [...new Set(s.split(/[,;\n]+/).map(normNum).filter(x=>x.length>=7))];
const spilledM3 = () => S.spill*M3_PER_PCT;
let grp="team";

function authMsg(){
  const t=new Date();
  return `🚨 FLOOD ${S.flood?"EMERGENCY":"ALERT"} — HydroGuard Sector-04 storm basin ${S.flood?"is OVERTOPPING":"is near capacity"}.\nLevel: ${S.water.toFixed(1)}% (${depth(S.water).toFixed(2)} m of ${MAX_DEPTH} m)${S.flood?`\nEst. spilled: ${spilledM3().toFixed(1)} m³`:""}\nPumps: ${activePumps()}/4 · Spillway: ${Math.round(S.gate)}%\nState: ${STATES[S.state].key} ${STATES[S.state].name} (${modeText()})\nTime: ${pad(t.getHours())}:${pad(t.getMinutes())}\nRequesting immediate response.`;
}
function pubMsg(){
  const en=$("eNum").value.trim()||"1122";
  return `⚠️ FLOOD ${S.flood?"WARNING":"ADVISORY"} — Sector-04\n${S.flood?"The storm basin is overflowing.":"Storm basin water is very high."} Avoid low-lying roads, underpasses and drains. Move to higher ground and never drive through floodwater.\nEmergency: ${en}`;
}
const msgFor = g => g==="auth" ? authMsg() : g==="pub" ? pubMsg() : buildMsg();

/* sms: link — iOS wants &body=, Android wants ?body=; an anchor click is more reliable than location.href */
function smsLink(to,body){
  const sep=/iP(hone|ad|od)/.test(navigator.userAgent)?"&":"?";
  const a=document.createElement("a");
  a.href=`sms:${to}${sep}body=${encodeURIComponent(body)}`;
  document.body.appendChild(a); a.click(); a.remove();
}
function openSms(nums,body,label){
  if(!nums){ toast("Add a phone number first"); return; }
  log(`SMS dispatched — ${label}`,"m");
  smsLink(nums,body);
}
/* citizen broadcast (local fallback queue) */
let bq={list:[],i:0};
function showQueue(){
  const active=bq.i<bq.list.length;
  document.querySelectorAll(".qbtn").forEach(b=>{
    b.style.display=bq.list.length?"flex":"none";
    b.textContent=active?`📤 Send to next citizen (${bq.i+1}/${bq.list.length})`:`✅ All ${bq.list.length} sent — tap to restart`;
  });
}
function sendNext(){
  if(!bq.list.length) return;
  if(bq.i>=bq.list.length) bq.i=0;
  const n=bq.list[bq.i++];
  log(`SMS dispatched — citizen ${bq.i}/${bq.list.length} (${n})`,"m");
  smsLink(n,pubMsg());
  showQueue();
}
function openWa(number,body,label){
  const ph=number.replace(/^\+/,"");
  if(!ph){ toast("Add a phone number first"); return; }
  log(`WhatsApp dispatched — ${label}`,"m");
  const url=`https://wa.me/${ph}?text=${encodeURIComponent(body)}`;
  const w=window.open(url,"_system");
  if(!w) window.location.href=url;
}
function copyText(t){
  try{ if(navigator.clipboard&&navigator.clipboard.writeText){ navigator.clipboard.writeText(t); return true; } }catch(_){}
  try{ const ta=document.createElement("textarea"); ta.value=t; ta.style.cssText="position:fixed;opacity:0;user-select:text;-webkit-user-select:text"; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); return true; }catch(_){ return false; }
}
async function shareText(body){
  log("Public advisory shared","m");
  if(navigator.share){
    try{ await navigator.share({title:"HydroGuard flood advisory",text:body}); return; }
    catch(e){ if(e&&e.name==="AbortError") return; }
  }
  toast(copyText(body)?"Advisory copied — paste it anywhere":"Couldn't share");
}
function dispatch(g,mode){
  const hg = window.HydroGuard;
  if(backendMode && hg && typeof hg.onDispatch === "function"){
    let recipients=[], label="", customMessage=msgFor(g);
    if(g==="team"){
      const ph=normNum(num("fPhone"));
      if(!ph){ toast("Add a phone number first"); return; }
      recipients=[ph]; label=`team (${$("fName").value.trim()||ph})`;
    } else if(g==="auth"){
      const ph=normNum(num("aPhone"));
      if(!ph){ toast("Add a phone number first"); return; }
      recipients=[ph]; label=`authorities (${$("aName").value.trim()||ph})`;
    } else {
      if(mode==="share"){
        shareText(pubMsg());
        hg.onDispatch({audience:"pub",channel:"share",recipients:["public-advisory"],label:"public-share",customMessage:pubMsg()});
        return;
      }
      recipients=splitNums($("cNums").value);
      if(!recipients.length){ toast("Add citizen numbers first"); return; }
      label=`citizens (${recipients.length})`;
    }
    hg.onDispatch({
      audience:g,
      channel:mode==="wa"?"whatsapp":"sms",
      recipients,
      label,
      customMessage
    });
    return;
  }

  if(g==="team"){
    const ph=num("fPhone"), nm=$("fName").value.trim()||ph;
    mode==="wa" ? openWa(ph,buildMsg(),`team (${nm})`) : openSms(ph,buildMsg(),`team (${nm})`);
  } else if(g==="auth"){
    const ph=num("aPhone"), nm=$("aName").value.trim()||ph;
    mode==="wa" ? openWa(ph,authMsg(),`authorities (${nm})`) : openSms(ph,authMsg(),`authorities (${nm})`);
  } else {
    if(mode==="share"){ shareText(pubMsg()); return; }
    const list=splitNums($("cNums").value);
    if(!list.length){ toast("Add citizen numbers first"); return; }
    bq={list,i:0}; sendNext();
  }
}
function launchSms(auto){
  const ph=num("fPhone");
  if(!ph){ toast("Enter a phone number first"); return; }
  openSms(ph,buildMsg(),`${auto?"auto-alert, ":""}team (${$("fName").value.trim()||ph})`);
}

/* flood emergency screen */
function showModal(on){ $("floodModal").classList.toggle("show",on); if(on) updateModal(); }
function updateModal(){
  let t,s;
  if(S.flood){ t="FLOODING — basin overtopping"; s="Water is spilling over the rim. Alert authorities and warn residents now."; }
  else if(S.water>=90){ t="Flood risk — basin near capacity"; s="Pumps and spillway are working to bring the level down. Consider alerting authorities."; }
  else { t="Flood alert preview"; s="This is how the emergency screen looks. Messages use the current live readings."; }
  $("amTitle").textContent=t; $("amSub").textContent=s;
  $("amLvl").textContent=S.water.toFixed(1)+"%";
  $("amSpill").textContent=spilledM3().toFixed(1)+" m³";
  $("amPumps").textContent=`${activePumps()}/4`;
}

/* ============ render (per tick / per event) ============ */
function heroInfo(){
  const w=S.water, n=S.state;
  let icon,title,sub;
  if(n===1){ icon="✅"; title="All clear"; sub=`Level normal at ${w.toFixed(1)}%. Pumps on standby.`; }
  else if(n===2){ icon="🌧️"; title="Level rising"; sub="Lead pump on, spillway opened to 40%."; }
  else if(n===3){ icon="⚠️"; title="Critical — mitigating"; sub="All 4 pumps running, spillway at 85%."; }
  else if(n===4){ icon="🚨"; title="Dispatch the team"; sub="Above 90% — send an alert now."; }
  else { icon="🔄"; title="Recovering"; sub=`Waiting for ${CFG.S5_EXIT}% to return to normal.`; }
  if(w<=DRY){ icon="🛑"; title="Low level — pumps locked"; sub="At or below 10%: dry-run safety active."; }
  if(S.flood){ icon="🌊"; title="FLOODING — basin overtopping"; sub=`Spilling ${S.spillRate.toFixed(2)} %/s · ~${spilledM3().toFixed(1)} m³ lost. Alert authorities & citizens.`; return {icon,title,sub}; }
  if(S.manual) sub+=" Manual control.";
  else if(!S.plc) sub+=" PLC paused.";
  return {icon,title,sub};
}
function sevOf(){
  if((S.state>=3&&S.state<=4)||S.water>=90) return "crit";
  if(S.state===2) return "warn";
  if(S.state===5) return "info";
  return "ok";
}
let lastCode=0;
function render(){
  const st=STATES[S.state], w=S.water;
  const app=$("app");
  app.style.setProperty("--sev",SEV[sevOf()]);
  app.classList.toggle("pulse",S.state===4||w>=90);
  const d=new Date(); $("clock").textContent=`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  $("statePill").className="pill "+(S.flood?"c-crit":st.cls);
  $("statePillTxt").textContent=S.flood?"🌊 FLOOD":`${st.key}: ${st.name}`;
  $("modeSub").textContent = modeText() + (S.storm?" · STORM":"");
  $("stormTag").textContent = S.storm ? `⛈ t+${S.stormTick}` : "";
  $("navDot").classList.toggle("show",S.manual||!S.plc);
  $("bnOverride").classList.toggle("show",S.manual);
  $("bnOverride2").classList.toggle("show",S.manual);
  $("bnOffline").classList.toggle("show",!S.plc);
  $("bnFlood").classList.toggle("show",S.flood);
  $("tank").classList.toggle("flood",S.flood);
  $("spillBadge").textContent=`⚠ OVERTOPPING · ${S.spillRate.toFixed(2)} %/s`;
  if($("floodModal").classList.contains("show")) updateModal();
  // status
  const h=heroInfo();
  $("heroIcon").textContent=h.icon; $("heroTitle").textContent=h.title; $("heroSub").textContent=h.sub;
  $("heroBtn").classList.toggle("show",S.flood||S.state===3||S.state===4);
  document.querySelectorAll("#jumper .step").forEach(b=>{
    const n=+b.dataset.s; b.classList.toggle("on",n===S.state); b.classList.toggle("done",n<S.state);
  });
  $("stepFill").style.width=(80*(S.state-1)/4)+"%";
  // water colour class (height is animated in frame())
  $("water").className="water"+(w>=90?" crit":(w>80?" warn":""));
  // flow tiles
  const nf=$("netFlow");
  nf.firstChild.nodeValue=(S.net>=0?"+":"")+S.net.toFixed(2);
  nf.style.color = S.net>0.005?"var(--crit)":(S.net<-0.005?"var(--ok)":"var(--text)");
  $("icNet").textContent = S.net>0.005?"▲":(S.net<-0.005?"▼":"≈");
  $("icNet").style.color = S.net>0.005?"var(--crit)":(S.net<-0.005?"var(--ok)":"var(--dim)");
  $("inFlow").firstChild.nodeValue=S.inflow.toFixed(2);
  $("outFlow").firstChild.nodeValue=S.outflow.toFixed(2);
  $("pumpFlow").firstChild.nodeValue=S.pumpFlow.toFixed(2);
  $("icPump").className="ic"+(activePumps()?" spin":""); $("icPump").style.color=activePumps()?"":"var(--dim)";
  // chart
  const n=HIST.length;
  if(n>1){
    const step=300/(MAXH-1);
    const pts=HIST.map((v,i)=>`${(i*step).toFixed(1)},${(100-v).toFixed(1)}`);
    $("chartLine").setAttribute("points",pts.join(" "));
    $("chartArea").setAttribute("d",`M0,100 L${pts.join(" L")} L${((n-1)*step).toFixed(1)},100 Z`);
  }
  $("chartNow").textContent=`now ${w.toFixed(1)}%`;
  // KPI strip
  $("tWater").textContent=w.toFixed(1)+"%"; $("tWater").style.color=w>=90?"var(--crit)":(w>80?"var(--warn)":"var(--cyan)");
  $("tWaterS").textContent=depth(w).toFixed(2)+" m";
  $("bWater").style.width=w+"%"; $("bWater").style.background=w>=90?"var(--crit)":(w>80?"var(--warn)":"var(--cyan)");
  $("tPumps").textContent=`${activePumps()}/4`;
  $("tPumpsS").textContent=pumpLps().toLocaleString()+" L/s";
  $("bPumps").style.width=(activePumps()/4*100)+"%";
  $("tGate").textContent=Math.round(S.gate)+"%";
  $("tGateS").textContent=`out ${S.outflow.toFixed(2)}`;
  $("bGate").style.width=S.gate+"%";
  $("tIn").textContent=S.inflow.toFixed(2);
  $("tInS").textContent=S.storm?"%/s storm":"%/s base";
  $("bIn").style.width=clamp(S.inflow/PEAK_IN*100,0,100)+"%";
  // dock
  setSw($("swPlc"),S.plc);
  $("plcSub").textContent = !S.plc ? "Offline · holding" : (S.manual ? "Online · override" : "Online");
  const sb=$("btnStorm"); sb.textContent=S.storm?"■ Stop":"▶ Storm"; sb.className="btn "+(S.storm?"stop":"run");
  // controls tab
  document.querySelectorAll(".pump").forEach((el,i)=>{
    el.classList.toggle("on",S.pumps[i]);
    el.querySelector(".st").textContent=S.pumps[i]?"ON":"OFF";
  });
  $("pumpCount").textContent=`${activePumps()} / 4 on`;
  $("gateOut").textContent=`outflow ${S.outflow.toFixed(2)} %/s`;
  document.querySelectorAll("#gatePresets button").forEach(b=>b.classList.toggle("on",+b.dataset.v===Math.round(S.gate)));
  $("msgPreview").textContent=msgFor(grp);
  updateViz();
  document.querySelectorAll(".node").forEach(el=>el.classList.toggle("on",+el.dataset.s===S.state));
  if(lastCode!==S.state){
    lastCode=S.state;
    $("codeState").textContent=st.key;
    $("code").innerHTML=hl(CODE[S.state]);
  }
}

/* ============ animation loop — smooth visuals at display refresh rate ============ */
function frame(){
  const k=0.12;                                   // exponential smoothing factor
  V.water += (S.water - V.water)*k; if(Math.abs(S.water-V.water)<0.004) V.water=S.water;
  V.gate  += (S.gate  - V.gate )*k; if(Math.abs(S.gate -V.gate )<0.004) V.gate =S.gate;

  $("water").style.height=V.water+"%";
  $("lvlPct").textContent=V.water.toFixed(1)+"%";
  $("lvlM").textContent=depth(V.water).toFixed(2)+" m";
  animViz();

  const sc=$("scrub");
  if(!drag.scrub){ sc.value=V.water; setFill(sc); $("scrubVal").textContent=V.water.toFixed(1)+"%"; }
  const gs=$("gateSlider");
  if(!drag.gate){ gs.value=V.gate; setFill(gs); $("gateVal").textContent=Math.round(V.gate)+"%"; }
  requestAnimationFrame(frame);
}

/* syntax highlight */
function hl(src){
  const esc=src.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  return esc.replace(/(\/\/.*$)|\b(if|else|goto|state)\b|\b(pumps|gate|sms|alert)\b(?=\.)|\b(on|set|send)\b(?=\()|\b(S[1-5])\b|\b(\d+)\b/gm,
    (m,c,k,o,f,s,n)=> c?`<span class="cm">${c}</span>`:k?`<span class="k">${k}</span>`:o?`<span class="cs">${o}</span>`:f?`<span class="f">${f}</span>`:s?`<span class="n2">${s}</span>`:`<span class="n2">${n}</span>`);
}

/* ============ static UI ============ */
const IMPELLER=`<svg class="imp" viewBox="0 0 48 48"><circle cx="24" cy="24" r="21" fill="none" stroke="currentColor" stroke-width="2" opacity=".35"/><g fill="currentColor"><path d="M24 24 L24 6 A18 18 0 0 1 40 15 Z"/><path d="M24 24 L24 6 A18 18 0 0 1 40 15 Z" transform="rotate(90 24 24)"/><path d="M24 24 L24 6 A18 18 0 0 1 40 15 Z" transform="rotate(180 24 24)"/><path d="M24 24 L24 6 A18 18 0 0 1 40 15 Z" transform="rotate(270 24 24)"/></g><circle cx="24" cy="24" r="4" fill="#0a1220" stroke="currentColor" stroke-width="2"/></svg>`;
function build(){
  $("scale").innerHTML=[100,75,50,25,0].map(v=>`<span style="bottom:${v}%">${v}</span>`).join("");
  $("jumper").insertAdjacentHTML("beforeend",[1,2,3,4,5].map(n=>`<button class="step" data-s="${n}"><b>S${n}</b><span>${STATES[n].name.slice(0,6)}</span></button>`).join(""));
  $("pumpGrid").innerHTML=PUMPS.map((p,i)=>`<button class="pump" data-i="${i}">${IMPELLER}<span class="st">OFF</span><div><div class="n">${p.name}</div><div class="s">${p.lps.toLocaleString()} L/s<br>−${p.rate.toFixed(2)} %/s</div></div></button>`).join("");
  $("gatePresets").innerHTML=[0,15,40,85,100].map(v=>`<button data-v="${v}">${v===0?"Shut":v===100?"Full":v+"%"}</button>`).join("");
  $("flow").innerHTML=[1,2,3,4,5].map(n=>{
    const st=STATES[n];
    return `<button class="node" data-s="${n}" data-n="S${n}" style="--nc:${st.nc}">
      <div class="t"><span>${st.name}</span><span class="tag ${st.cls}">${st.pumps}P · ${st.gate}%</span></div>
      <div class="d">${st.desc}</div>
      <div class="exits">${RULES[n].map(r=>`<span class="exit ${r.up?"up":"dn"}">${r.up?"▲":"▼"} ${STATES[r.to].key} · ${r.txt}</span>`).join("")}</div>
    </button>`;
  }).join("");
}

/* ============ gauge + process-flow visuals ============ */
const GC=2*Math.PI*54, GA=GC*0.75, GU=GA/100;
const PY=[100,120,140,160];
function polar(r,pc){const a=(135+pc*2.7)*Math.PI/180;return [70+r*Math.cos(a),70+r*Math.sin(a)];}
function buildViz(){
  const zone=(a,b,c)=>`<circle cx="70" cy="70" r="54" fill="none" stroke="${c}" stroke-opacity=".3" stroke-width="9" stroke-dasharray="${a===0?`${b*GU} 999`:`0 ${a*GU} ${(b-a)*GU} 999`}" transform="rotate(135 70 70)"/>`;
  let ticks="";
  for(let p=0;p<=100;p+=10){const [x1,y1]=polar(60,p),[x2,y2]=polar(p%50===0?66:63,p);ticks+=`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#5d7396" stroke-width="${p%50===0?1.6:1}" stroke-linecap="round"/>`;}
  let labs="";
  [[0,"0"],[10,"10"],[50,"50"],[80,"80"],[100,"100"]].forEach(([p,t])=>{const [x,y]=polar(73,p);labs+=`<text class="gtxt" x="${x.toFixed(1)}" y="${(y+2.5).toFixed(1)}" text-anchor="middle">${t}</text>`;});
  $("gauge").innerHTML=`<svg viewBox="-12 -12 164 164" aria-label="Level gauge">
    <circle cx="70" cy="70" r="54" fill="none" stroke="#0a1220" stroke-width="12" stroke-dasharray="${GA} 999" transform="rotate(135 70 70)" stroke-linecap="round"/>
    ${zone(0,10,"#f59e0b")}${zone(10,80,"#38bdf8")}${zone(80,90,"#f59e0b")}${zone(90,100,"#ef4444")}
    ${ticks}${labs}
    <circle id="gArc" cx="70" cy="70" r="54" fill="none" stroke="#38bdf8" stroke-width="9" stroke-linecap="round" stroke-dasharray="0 999" transform="rotate(135 70 70)"/>
    <circle id="gKnob" r="6.5" fill="#fff" stroke="#38bdf8" stroke-width="3"/>
    <text class="gtxt" x="70" y="52" text-anchor="middle" letter-spacing="1.6">LEVEL</text>
    <text id="gPct" x="70" y="76" text-anchor="middle" font-family="ui-monospace,Menlo,monospace" font-size="25" font-weight="800" fill="#e8f0fa">42.0%</text>
    <text id="gM" class="gtxt" x="70" y="91" text-anchor="middle" font-size="8.5">3.15 m</text>
    <text id="gSt" class="gtxt" x="70" y="122" text-anchor="middle" letter-spacing="1.4" font-weight="700">S1 NORMAL</text></svg>`;

  let pumps="";
  PUMPS.forEach((p,i)=>{const y=PY[i];
    pumps+=`<g id="fvPg${i}"><path class="pipe" d="M202 ${y}H266" stroke-width="6"/>
      <path class="flw" id="fvP${i}" d="M202 ${y}H266" stroke="#34d399" stroke-width="2.4"/>
      <text class="fvt" x="206" y="${y-5}" font-size="6.5">${p.name.toUpperCase()}</text>
      <circle cx="244" cy="${y}" r="9" fill="#0d1729" stroke="#3a5070" stroke-width="1.5"/>
      <path class="pimp" d="M244 ${y-6}V${y+6}M238 ${y}H250" stroke="#7f93b3" stroke-width="1.8" stroke-linecap="round"/>
      <text class="fvv" id="fvPv${i}" x="272" y="${y+3}">0.00</text></g>`;});
  $("fv2d").innerHTML=`<svg id="fvsvg" viewBox="0 0 360 188" aria-label="Process flow diagram">
    <defs><linearGradient id="fvw" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#38bdf8" stop-opacity=".95"/><stop offset="1" stop-color="#0369a1"/></linearGradient>
    <clipPath id="fvc"><rect x="119" y="15" width="82" height="160" rx="11"/></clipPath></defs>
    <path class="pipe" d="M0 52H118" stroke-width="12"/><path class="flw" id="fvIn" d="M0 52H118" stroke="#38bdf8" stroke-width="4"/>
    <text class="fvt" x="4" y="36">INFLOW</text><text class="fvv" id="fvInV" x="4" y="74">0.24</text>
    <rect x="118" y="14" width="84" height="162" rx="12" fill="#08101f" stroke="#3a5070" stroke-width="1.5"/>
    <g clip-path="url(#fvc)"><rect id="fvWater" x="119" y="105" width="82" height="70" fill="url(#fvw)"/>
      <rect id="fvSheen" x="119" y="105" width="82" height="2" fill="#bae6fd" opacity=".7"/></g>
    <text id="fvLvl" x="160" y="100" text-anchor="middle" font-family="ui-monospace,Menlo,monospace" font-size="15" font-weight="800" fill="#fff" style="paint-order:stroke;stroke:#00000088;stroke-width:3px">42%</text>
    <g id="fvSplW"><path class="flw" id="fvSpl1" d="M112 14V70" stroke="#f87171" stroke-width="3" style="opacity:1"/><path class="flw" id="fvSpl2" d="M208 14V70" stroke="#f87171" stroke-width="3" style="opacity:1"/>
      <text class="fvt" x="160" y="9" text-anchor="middle" fill="#f87171" style="fill:#f87171">OVERTOPPING</text></g>
    <path class="pipe" d="M202 52H360" stroke-width="12"/><path class="flw" id="fvSp" d="M202 52H360" stroke="#34d399" stroke-width="4"/>
    <g id="fvGate"><rect x="226" y="34" width="9" height="36" rx="2" fill="#a78bfa" style="filter:drop-shadow(0 0 5px #a78bfa)"/></g>
    <path d="M224 30V74M237 30V74" stroke="#2a3a57" stroke-width="1.5"/>
    <text class="fvt" x="206" y="30">SPILLWAY</text><text class="fvv" id="fvSpV" x="244" y="38">15%</text>
    <text class="fvt" x="330" y="86" text-anchor="end" style="font-size:7px">→ OUTLET</text>
    ${pumps}</svg>`;
}
function setFlow(id,rate,on){
  const e=$(id); if(!e) return;
  if(on===false||rate<0.01){e.style.opacity=0;return;}
  e.style.opacity=1; e.style.setProperty("--d",clamp(0.4/rate,0.25,4).toFixed(2)+"s");
}
const fmtT = s => s>=5940 ? "99:+" : `${pad(Math.floor(s/60))}:${pad(Math.floor(s%60))}`;
function updateViz(){
  setFlow("fvIn",S.inflow,true);
  $("fvIn").setAttribute("stroke-width",clamp(2+S.inflow*1.3,2,8).toFixed(1));
  $("fvInV").textContent=S.inflow.toFixed(2)+" %/s";
  setFlow("fvSp",S.outflow,S.gate>0.5);
  $("fvSp").setAttribute("stroke-width",clamp(2+S.outflow*1.6,2,9).toFixed(1));
  $("fvSpV").textContent=`gate ${Math.round(S.gate)}% · ${S.outflow.toFixed(2)}`;
  PUMPS.forEach((p,i)=>{
    $("fvPg"+i).classList.toggle("pump-on",S.pumps[i]);
    setFlow("fvP"+i,p.rate,S.pumps[i]);
    $("fvPv"+i).textContent=S.pumps[i]?"−"+p.rate.toFixed(2):"off";
    $("fvPv"+i).style.fill=S.pumps[i]?"#34d399":"#52627d";
  });
  $("fvsvg").classList.toggle("fl",S.flood);
  $("flowTag").textContent=`in ${S.inflow.toFixed(2)} · out ${(S.outflow+S.pumpFlow).toFixed(2)}`;
  // gauge side stats
  const w=S.water; let eta="—",etas="steady";
  if(S.flood){eta="FLOOD";etas="overtopping";}
  else if(S.net>0.005){const t=w<80?80:100; eta=fmtT((t-w)/S.net); etas=`to ${t}%`;}
  else if(S.net<-0.005){const t=w>50?50:(w>DRY?DRY:null); if(t!==null){eta=fmtT((w-t)/-S.net); etas=`to ${t}%`;}}
  $("gEta").textContent=eta; $("gEtaS").textContent=etas;
  $("gEta").style.color=S.flood?"var(--crit)":(S.net>0.005?"var(--warn)":(S.net<-0.005?"var(--ok)":"var(--text)"));
  $("gHead").textContent=((100-w)*M3_PER_PCT).toFixed(1)+" m³";
  const z=S.flood?["OVERTOP","var(--crit)"]:w>=90?["CRITICAL","var(--crit)"]:w>80?["WARNING","var(--warn)"]:w<=DRY?["DRY","var(--warn)"]:["NORMAL","var(--ok)"];
  $("gZone").textContent=z[0]; $("gZone").style.color=z[1];
  $("gZoneS").textContent=`${STATES[S.state].key} ${STATES[S.state].name}`;
  $("gaugeTag").textContent=activePumps()+"/4 pumps";
  $("gSt").textContent=`${STATES[S.state].key} ${STATES[S.state].name}`;
}
function animViz(){
  const w=V.water, col=w>=90?"#ef4444":(w>80?"#f59e0b":"#38bdf8");
  const arc=$("gArc"); if(!arc) return;
  arc.setAttribute("stroke-dasharray",`${(w*GU).toFixed(2)} 999`);
  arc.setAttribute("stroke",col); arc.style.filter=`drop-shadow(0 0 5px ${col})`;
  const [kx,ky]=polar(54,w), kn=$("gKnob");
  kn.setAttribute("cx",kx.toFixed(2)); kn.setAttribute("cy",ky.toFixed(2)); kn.setAttribute("stroke",col);
  $("gPct").textContent=w.toFixed(1)+"%"; $("gM").textContent=depth(w).toFixed(2)+" m";
  const h=160*w/100, y=175-h;
  $("fvWater").setAttribute("y",y.toFixed(1)); $("fvWater").setAttribute("height",h.toFixed(1));
  $("fvSheen").setAttribute("y",y.toFixed(1));
  $("fvLvl").textContent=w.toFixed(0)+"%";
  $("fvGate").setAttribute("transform",`translate(0 ${(-V.gate/100*30).toFixed(1)})`);
}

/* ============ 3D process flow (three.js, WebGL) ============ */
let view3d=null;
function setView(m){
  $("fv2d").style.display=m==="2d"?"block":"none";
  $("fv3d").style.display=m==="3d"?"block":"none";
  document.querySelectorAll("#vtog button").forEach(b=>b.classList.toggle("on",b.dataset.v===m));
  ls(()=>localStorage.setItem("hg_view",m));
}
function initView(){
  try{ view3d = typeof THREE!=="undefined" ? build3D($("fv3d")) : null; }
  catch(e){ console.warn("3D disabled:",e); $("fv3d").innerHTML=""; view3d=null; }
  if(!view3d){ document.querySelector('#vtog [data-v="3d"]').style.display="none"; setView("2d"); }
  else setView(ls(()=>localStorage.getItem("hg_view"))==="2d"?"2d":"3d");
}
function build3D(host){
  const T=THREE;
  const wrap=document.createElement("div"); wrap.className="v3wrap"; host.appendChild(wrap);
  const renderer=new T.WebGLRenderer({antialias:true,alpha:true,powerPreference:"high-performance"});
  if(!renderer.getContext()) throw new Error("WebGL unavailable");
  renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,1.75));
  renderer.toneMapping=T.ACESFilmicToneMapping; renderer.toneMappingExposure=1.2;
  renderer.setClearColor(0x000000,0);
  const cv=renderer.domElement; wrap.appendChild(cv);
  const scene=new T.Scene(); scene.fog=new T.Fog(0x070d1a,20,46);
  const cam=new T.PerspectiveCamera(36,1.4,.1,100);
  const root=new T.Group(); scene.add(root);

  /* --- lights --- */
  scene.add(new T.HemisphereLight(0xa9ccff,0x0a1020,1.25));
  const sun=new T.DirectionalLight(0xffffff,2.4); sun.position.set(6,11,8); scene.add(sun);
  const rim=new T.DirectionalLight(0x38bdf8,1.6); rim.position.set(-9,5,-7); scene.add(rim);
  const beacon=new T.PointLight(0xff3b3b,0,16,2); beacon.position.set(0,4.5,0); scene.add(beacon);

  /* --- helpers --- */
  const ctx2=(w,h)=>{const c=document.createElement("canvas");c.width=w;c.height=h;return [c,c.getContext("2d")];};
  const radial=(a,b)=>{const [c,x]=ctx2(256,256);const g=x.createRadialGradient(128,128,0,128,128,128);g.addColorStop(0,a);g.addColorStop(1,b);x.fillStyle=g;x.fillRect(0,0,256,256);return new T.CanvasTexture(c);};
  const sprite=radial("rgba(255,255,255,1)","rgba(255,255,255,0)");
  function label(txt,col="#cfe3ff",sc=1){
    const [c,x]=ctx2(320,72);
    x.fillStyle="rgba(6,12,24,.82)"; x.strokeStyle=col; x.lineWidth=3;
    x.beginPath(); if(x.roundRect) x.roundRect(4,6,312,60,30); else x.rect(4,6,312,60); x.fill(); x.stroke();
    x.font="700 30px ui-monospace,Menlo,monospace"; x.textAlign="center"; x.textBaseline="middle"; x.fillStyle=col; x.fillText(txt,160,38);
    const s=new T.Sprite(new T.SpriteMaterial({map:new T.CanvasTexture(c),transparent:true,depthTest:false}));
    s.scale.set(2.2*sc,.5*sc,1); s.renderOrder=20; return s;
  }
  const M={
    steel:new T.MeshStandardMaterial({color:0x34496a,metalness:.8,roughness:.32}),
    dark:new T.MeshStandardMaterial({color:0x101a2c,metalness:.5,roughness:.65}),
    motor:new T.MeshStandardMaterial({color:0x1d4170,metalness:.65,roughness:.35}),
    glass:new T.MeshStandardMaterial({color:0x7dd3fc,transparent:true,opacity:.09,roughness:.1,depthWrite:false,side:T.DoubleSide}),
    pipe:new T.MeshStandardMaterial({color:0x6f93c4,metalness:.6,roughness:.22,transparent:true,opacity:.32,depthWrite:false,side:T.DoubleSide}),
    violet:new T.MeshStandardMaterial({color:0x7c5cf0,emissive:0x5b3fd0,emissiveIntensity:.8,metalness:.5,roughness:.3}),
  };
  const V3=(a)=>new T.Vector3(a[0],a[1],a[2]);
  function pipe(a,b,r=.18){
    const A=V3(a),B=V3(b),d=B.clone().sub(A),len=d.length(); d.normalize();
    const m=new T.Mesh(new T.CylinderGeometry(r,r,len,18,1,true),M.pipe);
    m.position.copy(A).add(B).multiplyScalar(.5); m.quaternion.setFromUnitVectors(new T.Vector3(0,1,0),d); root.add(m);
    [A,B].forEach(p=>{const f=new T.Mesh(new T.TorusGeometry(r*1.2,.045,8,22),M.steel);f.position.copy(p);f.quaternion.setFromUnitVectors(new T.Vector3(0,0,1),d);root.add(f);});
  }
  function edges(geo,pos,col=0x7dd3fc,op=.7){
    const l=new T.LineSegments(new T.EdgesGeometry(geo),new T.LineBasicMaterial({color:col,transparent:true,opacity:op}));
    l.position.set(...pos); root.add(l); return l;
  }

  /* --- ground --- */
  const gnd=new T.Mesh(new T.CircleGeometry(16,72),new T.MeshBasicMaterial({map:radial("rgba(40,90,150,.75)","rgba(8,14,26,0)"),transparent:true,depthWrite:false}));
  gnd.rotation.x=-Math.PI/2; gnd.position.y=-.215; root.add(gnd);
  const grid=new T.GridHelper(32,32,0x1f5a8c,0x142e4d); grid.position.y=-.21; grid.material.transparent=true; grid.material.opacity=.45; root.add(grid);

  /* --- tank --- */
  const slab=new T.Mesh(new T.BoxGeometry(4.5,.22,3.5),M.steel); slab.position.y=-.11; root.add(slab);
  const tankGeo=new T.BoxGeometry(4,3,3);
  const glass=new T.Mesh(tankGeo,M.glass); glass.position.y=1.5; glass.renderOrder=3; root.add(glass);
  edges(tankGeo,[0,1.5,0]);
  [[-2,-1.5],[2,-1.5],[2,1.5],[-2,1.5]].forEach(([x,z])=>{const p=new T.Mesh(new T.CylinderGeometry(.06,.06,3.05,10),M.steel);p.position.set(x,1.5,z);root.add(p);});
  const ring=(y,col)=>{const pts=[[-2.04,-1.54],[2.04,-1.54],[2.04,1.54],[-2.04,1.54]].map(([x,z])=>new T.Vector3(x,y,z));const l=new T.LineLoop(new T.BufferGeometry().setFromPoints(pts),new T.LineBasicMaterial({color:col}));root.add(l);};
  ring(.3,0xfbbf24); ring(1.5,0x34d399); ring(2.4,0xf87171);
  const lbl=(t,c,x,y,z,s=.8)=>{const l=label(t,c,s);l.position.set(x,y,z);root.add(l);return l;};
  lbl("80%","#f87171",-2.55,2.4,1.6,.5); lbl("50%","#34d399",-2.55,1.5,1.6,.5); lbl("10%","#fbbf24",-2.55,.3,1.6,.5);

  /* --- water --- */
  const wGeo=new T.BoxGeometry(3.94,1,2.94); wGeo.translate(0,.5,0);
  const wMat=new T.MeshStandardMaterial({color:0x38bdf8,transparent:true,opacity:.6,roughness:.12,metalness:.1,emissive:0x0a3a66,emissiveIntensity:.7,depthWrite:false});
  const water=new T.Mesh(wGeo,wMat); water.renderOrder=1; root.add(water);
  const sGeo=new T.PlaneGeometry(3.94,2.94,26,20); sGeo.rotateX(-Math.PI/2);
  const sMat=new T.MeshStandardMaterial({color:0x7dd3fc,transparent:true,opacity:.86,roughness:.05,metalness:.25,emissive:0x1d6fa8,emissiveIntensity:.55,side:T.DoubleSide,depthWrite:false});
  const surf=new T.Mesh(sGeo,sMat); surf.renderOrder=2; root.add(surf);
  const sp=sGeo.attributes.position, bx=new Float32Array(sp.count), bz=new Float32Array(sp.count);
  for(let i=0;i<sp.count;i++){bx[i]=sp.getX(i);bz[i]=sp.getZ(i);}

  /* --- particle streams --- */
  function stream(pts,{n=38,color=0x38bdf8,size=.2,spread=.05}={}){
    const curve=new T.CatmullRomCurve3(pts.map(V3),false,"centripetal"), len=curve.getLength();
    const pos=new Float32Array(n*3), geo=new T.BufferGeometry(); geo.setAttribute("position",new T.BufferAttribute(pos,3));
    const mat=new T.PointsMaterial({map:sprite,color,size,transparent:true,opacity:0,depthWrite:false,blending:T.AdditiveBlending,sizeAttenuation:true});
    const obj=new T.Points(geo,mat); obj.frustumCulled=false; obj.renderOrder=4; root.add(obj);
    const o=Array.from({length:n},(_,i)=>({u:i/n,x:(Math.random()-.5)*spread,y:(Math.random()-.5)*spread,z:(Math.random()-.5)*spread}));
    const tmp=new T.Vector3();
    return {mat,
      update(dt,speed,on,hide){
        mat.opacity+=((on?1:0)-mat.opacity)*Math.min(1,dt*6);
        if(mat.opacity<.01) return;
        const du=speed*dt/len;
        for(let i=0;i<n;i++){
          const p=o[i]; p.u=(p.u+du)%1; curve.getPoint(p.u,tmp);
          if(hide&&hide(tmp)){pos[i*3]=0;pos[i*3+1]=-60;pos[i*3+2]=0;}
          else{pos[i*3]=tmp.x+p.x;pos[i*3+1]=tmp.y+p.y;pos[i*3+2]=tmp.z+p.z;}
        }
        geo.attributes.position.needsUpdate=true;
      }};
  }

  /* --- inflow --- */
  pipe([-7.2,2.7,0],[-1.6,2.7,0],.2);
  const spout=new T.Mesh(new T.CylinderGeometry(.24,.2,.3,18),M.steel); spout.rotation.z=Math.PI/2; spout.position.set(-1.55,2.7,0); root.add(spout);
  const sIn=stream([[-7.2,2.7,0],[-2.6,2.7,0],[-1.6,2.7,0],[-1.5,2.2,0],[-1.5,.2,0]],{n:44,color:0x38bdf8,size:.22,spread:.08});
  lbl("INFLOW","#38bdf8",-5.4,3.45,0);

  /* --- spillway gate + channel --- */
  const gate=new T.Mesh(new T.BoxGeometry(.1,1.1,1.05),M.violet); gate.position.set(2.12,.55,0); root.add(gate);
  [[-.58],[.58]].forEach(([z])=>{const p=new T.Mesh(new T.BoxGeometry(.1,2.6,.1),M.steel);p.position.set(2.12,1.3,z);root.add(p);});
  const beam=new T.Mesh(new T.BoxGeometry(.12,.1,1.3),M.steel); beam.position.set(2.12,2.6,0); root.add(beam);
  const chFloor=new T.Mesh(new T.BoxGeometry(4.6,.08,1.2),M.steel); chFloor.position.set(4.4,.0,0); root.add(chFloor);
  [-.6,.6].forEach(z=>{const w=new T.Mesh(new T.BoxGeometry(4.6,.8,.05),M.glass);w.position.set(4.4,.4,z);root.add(w);});
  edges(new T.BoxGeometry(4.6,.8,1.2),[4.4,.4,0],0x34d399,.55);
  const sSp=stream([[1.5,.5,0],[2.4,.45,0],[4.4,.4,0],[6.7,.3,0]],{n:42,color:0x34d399,size:.2,spread:.16});
  lbl("SPILLWAY","#a78bfa",2.15,3.1,0);
  lbl("OUTFALL","#34d399",6.9,1.0,0,.65);

  /* --- pumps --- */
  const PX=[-1.5,-.5,.5,1.5], PZ=3.4, pump3=[];
  PUMPS.forEach((p,i)=>{
    const x=PX[i]; pipe([x,.5,1.5],[x,.5,3.05],.15); pipe([x,.5,3.75],[x,.5,5.2],.15);
    const g=new T.Group(); g.position.set(x,.5,PZ); root.add(g);
    const base=new T.Mesh(new T.BoxGeometry(.85,.1,1.3),M.dark); base.position.set(0,-.43,0); g.add(base);
    const cas=new T.Mesh(new T.CylinderGeometry(.3,.3,.7,28),M.steel); cas.rotation.x=Math.PI/2; g.add(cas);
    const mot=new T.Mesh(new T.CylinderGeometry(.21,.21,.6,24),M.motor); mot.position.y=.6; g.add(mot);
    for(let k=0;k<4;k++){const f=new T.Mesh(new T.TorusGeometry(.23,.025,8,24),M.steel);f.rotation.x=Math.PI/2;f.position.y=.38+k*.14;g.add(f);}
    const fan=new T.Group(); fan.position.y=.96;
    for(let k=0;k<3;k++){const b=new T.Mesh(new T.BoxGeometry(.5,.025,.09),M.steel);b.rotation.y=k*Math.PI/3;fan.add(b);}
    g.add(fan);
    const lamp=new T.Mesh(new T.SphereGeometry(.06,12,10),new T.MeshStandardMaterial({color:0x222,emissive:0x331111,emissiveIntensity:1}));
    lamp.position.set(.23,.3,0); g.add(lamp);
    const l=label(p.name.toUpperCase(),"#cfe3ff",.42); l.position.set(0,1.6,0); g.add(l);
    pump3.push({fan,lamp,w:0,
      st:stream([[x,.5,1.55],[x,.5,3.4],[x,.5,5.2]],{n:20,color:0x34d399,size:.16,spread:.07})});
  });
  pipe([-1.5,.5,5.2],[6.6,.5,5.2],.17);
  const sHead=stream([[-1.5,.5,5.2],[3,.5,5.2],[6.6,.5,5.2]],{n:44,color:0x34d399,size:.2,spread:.08});
  lbl("DRAINAGE PUMPS","#34d399",0,2.5,PZ+.2,.8);
  lbl("TO OUTFALL","#34d399",5.3,1.15,5.2,.6);

  /* --- overtopping --- */
  const flood=[[-.9,1.5],[.9,1.5],[0,-1.5]].map(([x,z])=>{const d=z>0?1:-1;
    return stream([[x,3.02,z-d*.05],[x,3.06,z+d*.4],[x,1.6,z+d*.7],[x,-.15,z+d*.9]],{n:30,color:0xff6b6b,size:.26,spread:.12});});

  /* --- camera rig --- */
  const P={iso:{yaw:.55,pitch:.44,dist:17.5},front:{yaw:0,pitch:.14,dist:17},top:{yaw:0,pitch:1.38,dist:20},side:{yaw:1.4,pitch:.3,dist:17}};
  const g={...P.iso}, c={...P.iso}, tgt=new T.Vector3(.5,1.0,1.7);
  let lastTouch=-1e9;

  /* --- HUD --- */
  const hud=document.createElement("div"); hud.className="v3hud";
  hud.innerHTML=`<div class="v3live"><i></i><span id="v3t">LIVE</span></div><div class="v3chips" id="v3chips">${["iso","front","top","side"].map(k=>`<button data-p="${k}"${k==="iso"?' class="on"':""}>${k.toUpperCase()}</button>`).join("")}</div>`;
  wrap.appendChild(hud);
  const chips=hud.querySelector("#v3chips");
  chips.addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;Object.assign(g,P[b.dataset.p]);lastTouch=performance.now();chips.querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));buzz(10);});

  /* --- interaction --- */
  cv.style.touchAction="pan-y";
  const ptrs=new Map(); let pinch0=0,dist0=0;
  cv.addEventListener("pointerdown",e=>{try{cv.setPointerCapture(e.pointerId);}catch(_){}
    ptrs.set(e.pointerId,{x:e.clientX,y:e.clientY}); lastTouch=performance.now();
    if(ptrs.size===2){const [a,b]=[...ptrs.values()];pinch0=Math.hypot(a.x-b.x,a.y-b.y);dist0=g.dist;}});
  cv.addEventListener("pointermove",e=>{const p=ptrs.get(e.pointerId);if(!p)return;
    const dx=e.clientX-p.x,dy=e.clientY-p.y;p.x=e.clientX;p.y=e.clientY;lastTouch=performance.now();
    if(ptrs.size===2){const [a,b]=[...ptrs.values()];const d=Math.hypot(a.x-b.x,a.y-b.y);if(pinch0&&d)g.dist=clamp(dist0*pinch0/d,9,27);}
    else{g.yaw-=dx*.008;g.pitch=clamp(g.pitch+dy*.006,.08,1.42);chips.querySelectorAll("button").forEach(x=>x.classList.remove("on"));}});
  const end=e=>{ptrs.delete(e.pointerId);pinch0=0;};
  ["pointerup","pointercancel"].forEach(ev=>cv.addEventListener(ev,end));
  cv.addEventListener("wheel",e=>{e.preventDefault();g.dist=clamp(g.dist+e.deltaY*.012,9,27);lastTouch=performance.now();},{passive:false});
  cv.addEventListener("dblclick",()=>{Object.assign(g,P.iso);});

  /* --- sizing --- */
  function fit(){const w=host.clientWidth;if(!w)return;const h=Math.round(clamp(w*.74,250,380));
    wrap.style.height=h+"px";renderer.setSize(w,h,false);cam.aspect=w/h;cam.updateProjectionMatrix();}
  if(typeof ResizeObserver!=="undefined") new ResizeObserver(fit).observe(host); else window.addEventListener("resize",fit);
  fit();

  /* --- render loop --- */
  const clk=new T.Clock(); let n=0,hudT=0;
  const cWater=new T.Color(), cTmp=new T.Color();
  function loop(){
    requestAnimationFrame(loop);
    if(document.hidden||!host.offsetWidth) return;
    const dt=Math.min(clk.getDelta(),.05), t=clk.elapsedTime; n++;
    const wl=3*V.water/100, w=V.water;

    // water volume, colour & waves
    water.scale.y=Math.max(.001,wl); surf.position.y=wl; water.visible=wl>.01; surf.visible=wl>.01;
    cWater.set(w>=90?0xf87171:(w>80?0xfbbf24:0x38bdf8));
    wMat.color.lerp(cWater,.1); wMat.emissive.copy(wMat.color).multiplyScalar(.2);
    sMat.color.lerp(cTmp.copy(cWater).lerp(new T.Color(0xffffff),.35),.1); sMat.emissive.copy(wMat.color).multiplyScalar(.28);
    const A=.016+clamp(S.inflow*.012,0,.05)+(S.flood?.035:0);
    for(let i=0;i<sp.count;i++){const x=bx[i],z=bz[i];
      sp.setY(i,Math.sin(x*2.2+t*1.7)*A+Math.cos(z*2.6+t*1.3)*A*.8+Math.sin((x+z)*3.1+t*2.3)*A*.5);}
    sp.needsUpdate=true; if(n%2===0) sGeo.computeVertexNormals();

    // gate
    gate.position.y=.55+V.gate/100*1.15;

    // flow streams
    sIn.update(dt,clamp(1+S.inflow*1.6,1,5),S.inflow>.01,p=>p.x>-1.7&&p.y<wl+.02&&p.x<-1.3);
    sSp.update(dt,clamp(1+S.outflow*1.8,1,5),S.gate>.5&&w>2&&S.outflow>.01);
    sHead.update(dt,clamp(1.2+S.pumpFlow*1.4,1,5),activePumps()>0);
    pump3.forEach((p,i)=>{const on=S.pumps[i];
      p.st.update(dt,1.4+PUMPS[i].rate*2.2,on);
      p.w+=((on?16:0)-p.w)*Math.min(1,dt*2.2); p.fan.rotation.y+=p.w*dt;
      p.lamp.material.emissive.setHex(on?0x10b981:0x3a1414); p.lamp.material.emissiveIntensity=on?2.2:.8;});
    flood.forEach(f=>f.update(dt,3.2,S.flood));
    beacon.intensity=S.flood?(30+Math.sin(t*9)*28):0;

    // camera
    const k=Math.min(1,dt*5);
    c.yaw+=(g.yaw-c.yaw)*k; c.pitch+=(g.pitch-c.pitch)*k; c.dist+=(g.dist-c.dist)*k;
    const sway=(performance.now()-lastTouch>6000)?Math.sin(t*.22)*.1:0, yaw=c.yaw+sway;
    cam.position.set(tgt.x+c.dist*Math.cos(c.pitch)*Math.sin(yaw),tgt.y+c.dist*Math.sin(c.pitch),tgt.z+c.dist*Math.cos(c.pitch)*Math.cos(yaw));
    cam.lookAt(tgt);
    renderer.render(scene,cam);

    hudT+=dt; if(hudT>.25){hudT=0;$("v3t").textContent=`${S.flood?"FLOOD":STATES[S.state].key} · ${w.toFixed(1)}% · ${activePumps()}/4 PUMPS`;}
  }
  loop();
  return {renderer,scene};
}

/* ============ actions ============ */
function sendBackend(action, payload){
  const hg = window.HydroGuard;
  if(backendMode && hg && typeof hg.onAction === "function"){
    hg.onAction(action, payload);
    return true;
  }
  return false;
}

function jump(n){
  if(sendBackend("jump_state",{state:n})){ buzz(30); return; }
  S.manual=false;
  const from=STATES[S.state].key;
  S.state=n; applySetpoints(n);
  log(`Operator forced ${from} → ${STATES[n].key} (test) — setpoints applied`,"m");
  buzz(30); render();
}
function releaseOverride(){
  if(sendBackend("release_override",{})){ toast("Releasing override on backend…"); buzz(30); return; }
  if(!S.manual) return;
  S.manual=false;
  if(S.plc) applySetpoints(S.state);
  log("Manual override released — Auto-PLC resumed","o"); toast("Override released"); buzz(30); render();
}
function engageOverride(why){
  if(!S.manual){ S.manual=true; log(`Manual override engaged (${why})`,"w"); }
}
function togglePlc(){
  if(sendBackend("toggle_plc",{})){ buzz(25); return; }
  S.plc=!S.plc;
  if(S.plc){
    S.manual=false; applySetpoints(S.state);
    log("Auto-PLC ONLINE — override cleared, state setpoints applied","o"); toast("Auto-PLC online");
  } else {
    log("Auto-PLC OFFLINE — holding last state","w"); toast("Auto-PLC offline — holding last state");
  }
  buzz(25); render();
}

$("jumper").addEventListener("click",e=>{const b=e.target.closest(".step");if(b)jump(+b.dataset.s)});
$("flow").addEventListener("click",e=>{const b=e.target.closest(".node");if(b){const n=+b.dataset.s;jump(n);toast(`Testing ${STATES[n].key}: ${STATES[n].name}`)}});
$("btnRelease").onclick=releaseOverride; $("btnRelease2").onclick=releaseOverride;
$("heroBtn").onclick=()=>{ if(S.flood) showModal(true); else goTab("controls"); };
$("btnFloodOpen").onclick=()=>showModal(true);
$("amClose").onclick=()=>showModal(false);
$("amAuth").onclick=()=>dispatch("auth","sms");
$("amAuthWa").onclick=()=>dispatch("auth","wa");
$("amTeam").onclick=()=>dispatch("team","sms");
$("amCit").onclick=()=>dispatch("pub","sms");
$("amShare").onclick=()=>dispatch("pub","share");
$("btnTestFlood").onclick=()=>showModal(true);
$("seg").addEventListener("click",e=>{
  const b=e.target.closest("button"); if(!b) return;
  grp=b.dataset.g;
  document.querySelectorAll("#seg button").forEach(x=>x.classList.toggle("on",x===b));
  document.querySelectorAll(".gp").forEach(x=>x.classList.toggle("on",x.id==="gp-"+grp));
  render();
});
$("swPlc").onclick=togglePlc;

$("pumpGrid").addEventListener("click",e=>{
  const b=e.target.closest(".pump"); if(!b) return;
  const i=+b.dataset.i, want=!S.pumps[i];
  if(want && S.water<=DRY){
    toast(`Interlock: can't start ${PUMPS[i].name} at ${DRY}% or below`);
    if(!sendBackend("set_pump",{index:i,on:want})){
      log(`Start of pump ${PUMPS[i].name} blocked by dry-run interlock at ${S.water.toFixed(1)}%`,"w");
    }
    buzz(80); return;
  }
  if(sendBackend("set_pump",{index:i,on:want})){ buzz(25); return; }
  engageOverride(`pump ${PUMPS[i].name}`);
  S.pumps[i]=want;
  log(`Pump ${PUMPS[i].name} manually ${want?"started":"stopped"}`,"m"); buzz(25); render();
});
$("btnAllOn").onclick=()=>{
  if(S.water<=DRY){ toast("Interlock: pumps can't start at 10% or below"); return; }
  if(sendBackend("all_pumps",{on:true})){ buzz(25); return; }
  engageOverride("start all pumps"); S.pumps=[true,true,true,true];
  log("All pumps manually started","m"); buzz(25); render();
};
$("btnAllOff").onclick=()=>{
  if(sendBackend("all_pumps",{on:false})){ buzz(25); return; }
  engageOverride("stop all pumps"); S.pumps=[false,false,false,false];
  log("All pumps manually stopped","m"); buzz(25); render();
};

let gateLogT;
function setGate(v,instant){
  if(instant && sendBackend("set_gate",{value:v})) return;
  if(!backendMode) engageOverride("spillway gate");
  S.gate=v;
  if(drag.gate||instant===false){ V.gate=v; }       // follow the finger exactly while dragging
  clearTimeout(gateLogT);
  if(backendMode){
    gateLogT=setTimeout(()=>sendBackend("set_gate",{value:v}),instant?0:250);
  } else {
    gateLogT=setTimeout(()=>log(`Spillway manually set to ${Math.round(S.gate)}%`,"m"),instant?0:600);
  }
  render();
}
$("gateSlider").addEventListener("input",e=>{
  const v=+e.target.value; $("gateVal").textContent=Math.round(v)+"%"; setFill(e.target);
  setGate(v,false);
});
$("gatePresets").addEventListener("click",e=>{const b=e.target.closest("button");if(b){setGate(+b.dataset.v,true);buzz(20)}});

$("scrub").addEventListener("input",e=>{
  S.water=+e.target.value; V.water=S.water;
  $("scrubVal").textContent=S.water.toFixed(1)+"%"; setFill(e.target);
  render();
});
$("scrub").addEventListener("change",e=>{
  const val=+e.target.value;
  if(sendBackend("set_water",{value:val})) return;
  log(`Water level set to ${val.toFixed(1)}% manually`,"i");
});

/* sliders follow live values unless a finger is actually on them */
[["scrub","scrub"],["gateSlider","gate"]].forEach(([id,key])=>{
  const el=$(id);
  const down=()=>{drag[key]=true};
  const up=()=>{drag[key]=false};
  el.addEventListener("pointerdown",down);
  el.addEventListener("touchstart",down,{passive:true});
  ["pointerup","pointercancel","touchend","touchcancel","change"].forEach(ev=>el.addEventListener(ev,up));
});

$("btnStorm").onclick=()=>{
  if(sendBackend("storm_toggle",{})){ buzz(30); return; }
  S.storm=!S.storm; S.stormTick=0;
  log(S.storm?"Storm simulation started":"Storm simulation stopped", S.storm?"w":"o"); buzz(30); render();
};
$("btnReset").onclick=()=>{
  if(sendBackend("reset",{})){
    showModal(false); bq={list:[],i:0}; showQueue();
    toast("Resetting on backend…"); buzz(30); return;
  }
  freshState(); HIST.push(S.water); showModal(false);
  bq={list:[],i:0}; showQueue();
  log("System reset — equilibrium 42.0%, gate 15%, S1 NORMAL","m");
  toast("System reset"); buzz(30); render();
};
$("btnSms").onclick=()=>dispatch("team","sms");
$("btnWa").onclick=()=>dispatch("team","wa");
$("btnAuthSms").onclick=()=>dispatch("auth","sms");
$("btnAuthWa").onclick=()=>dispatch("auth","wa");
$("btnPubSms").onclick=()=>dispatch("pub","sms");
$("btnPubShare").onclick=()=>dispatch("pub","share");
document.querySelectorAll(".qbtn").forEach(b=>b.onclick=sendNext);
$("btnClear").onclick=()=>{LOG.length=0;logIds.clear();renderLog();};
$("filters").addEventListener("click",e=>{
  const b=e.target.closest("button"); if(!b) return;
  logFilter=b.dataset.f;
  document.querySelectorAll("#filters button").forEach(x=>x.classList.toggle("on",x===b));
  renderLog();
});
function goTab(t){
  document.querySelectorAll("#nav button").forEach(x=>x.classList.toggle("on",x.dataset.t===t));
  document.querySelectorAll(".tab").forEach(x=>x.classList.toggle("on",x.id==="tab-"+t));
  document.querySelector("main").scrollTop=0; buzz(10);
}
document.querySelectorAll("#nav button").forEach(b=>b.onclick=()=>goTab(b.dataset.t));

/* ============ persistence ============ */
const LS={n:"hg_name",p:"hg_phone",a:"hg_auto"};
const FIELDS={fName:LS.n,fPhone:LS.p,aName:"hg_aname",aPhone:"hg_aphone",cNums:"hg_cnums",eNum:"hg_enum"};
let contactSyncT;
function getContactsPayload(){
  return {
    team_name: $("fName").value.trim(),
    team_phone: $("fPhone").value.trim(),
    auth_name: $("aName").value.trim(),
    auth_phone: $("aPhone").value.trim(),
    citizen_numbers: $("cNums").value.trim(),
    emergency_number: $("eNum").value.trim() || "1122",
  };
}
Object.entries(FIELDS).forEach(([id,key])=>{
  $(id).value=ls(()=>localStorage.getItem(key))||"";
  $(id).addEventListener("input",e=>{
    ls(()=>localStorage.setItem(key,e.target.value));
    render();
    const hg = window.HydroGuard;
    if(backendMode && hg && typeof hg.onContactsChange === "function"){
      clearTimeout(contactSyncT);
      contactSyncT=setTimeout(()=>hg.onContactsChange(getContactsPayload()),700);
    }
  });
});
autoAlert = ls(()=>localStorage.getItem(LS.a))==="1";
setSw($("swAuto"),autoAlert);
$("swAuto").onclick=()=>{
  const next=!autoAlert;
  if(sendBackend("set_auto_alert",{enabled:next})){
    autoAlert=next; setSw($("swAuto"),autoAlert);
    ls(()=>localStorage.setItem(LS.a,autoAlert?"1":"0"));
    buzz(20); return;
  }
  autoAlert=next; setSw($("swAuto"),autoAlert);
  ls(()=>localStorage.setItem(LS.a,autoAlert?"1":"0"));
  log(`Auto-alert ${autoAlert?"armed":"disarmed"}`,"m"); buzz(20);
};

/* ============ Backend Integration Bridge ============ */
window.HydroGuard = {
  onAction: null,
  onDispatch: null,
  onContactsChange: null,
  isBackendMode: () => backendMode,
  setBackendMode(enabled){
    backendMode = Boolean(enabled);
  },
  applyRemoteBasin(basin, opts={}){
    if(!basin) return;
    const prevFlood = S.flood;
    if(!drag.scrub) S.water = Number(basin.water_level ?? S.water);
    if(!drag.gate) S.gate = Number(basin.gate_pct ?? S.gate);
    S.pumps = Array.isArray(basin.pumps) ? basin.pumps.slice(0,4).map(Boolean) : S.pumps;
    S.state = Number(basin.state ?? S.state);
    S.manual = Boolean(basin.manual_override);
    S.plc = Boolean(basin.plc_online);
    S.storm = Boolean(basin.storm_active);
    S.stormTick = Number(basin.storm_tick ?? 0);
    S.inflow = Number(basin.inflow_rate ?? BASE_IN);
    S.outflow = Number(basin.outflow_rate ?? BASE_IN);
    S.pumpFlow = Number(basin.pump_flow_rate ?? 0);
    S.net = Number(basin.net_flow_rate ?? 0);
    S.spill = Number(basin.spill_pct ?? 0);
    S.spillRate = Number(basin.spill_rate ?? 0);
    S.flood = Boolean(basin.flood_active);
    S.alertLatched = Boolean(basin.alert_latched);
    S.tripLogged = Boolean(basin.trip_logged);
    S.takeoverLatched = Boolean(basin.takeover_latched);
    if(typeof basin.auto_alert === "boolean"){
      autoAlert = basin.auto_alert;
      setSw($("swAuto"), autoAlert);
    }
    if(opts.pushHistory !== false){
      HIST.push(S.water);
      if(HIST.length > MAXH) HIST.shift();
    }
    if(!prevFlood && S.flood){
      showModal(true);
      buzz([300,100,300,100,300]);
    } else if(prevFlood && !S.flood){
      showModal(false);
    }
    render();
  },
  setTelemetryHistory(rows){
    if(!Array.isArray(rows) || !rows.length) return;
    HIST.length = 0;
    rows.slice(-MAXH).forEach(r => HIST.push(Number(r.water_level ?? 42)));
    render();
  },
  setLogs(rows){
    if(!Array.isArray(rows)) return;
    LOG.length = 0;
    logIds.clear();
    rows.slice(0,200).forEach(r=>{
      if(r.id!=null) logIds.add(r.id);
      LOG.push({
        id: r.id ?? null,
        t: fmtTime(r.created_at),
        msg: r.message || "",
        type: r.log_type || "i",
        src: r.source || "backend",
      });
    });
    renderLog();
  },
  prependLogRow(r){
    if(!r) return;
    log(r.message || "", r.log_type || "i", r);
  },
  setContacts(c){
    if(!c) return;
    const map = {
      fName: [c.team_name ?? "", LS.n],
      fPhone: [c.team_phone ?? "", LS.p],
      aName: [c.auth_name ?? "", "hg_aname"],
      aPhone: [c.auth_phone ?? "", "hg_aphone"],
      cNums: [c.citizen_numbers ?? "", "hg_cnums"],
      eNum: [c.emergency_number ?? "1122", "hg_enum"],
    };
    Object.entries(map).forEach(([id,[val,lsKey]])=>{
      const el=$(id);
      if(document.activeElement!==el){
        el.value=val;
        ls(()=>localStorage.setItem(lsKey,val));
      }
    });
    render();
  },
  getContactsPayload,
  toast,
  log,
  render,
  goTab,
};

/* ============ boot ============ */
build(); buildViz();
log("HydroGuard SCADA online — Sector-04 basin at equilibrium 42.0%","o");
HIST.push(S.water);
render();
initView();
$("vtog").addEventListener("click",e=>{const b=e.target.closest("button");if(b&&b.dataset.v)setView(b.dataset.v)});
requestAnimationFrame(frame);
setInterval(tick,TICK_MS);
})();
