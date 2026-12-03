/* SPECTRA RF Watch
 * One dashboard, two data sources:
 *   - Simulated: generated contacts and traffic, for demos.
 *   - Live sensor: real Wi-Fi and BLE scans from server/spectra_server.py.
 * Flags (open networks, evil twins, trackers...) are worked out here from the
 * contacts, so the sensitivity sliders apply the same way to both sources.
 */
(()=>{
'use strict';

/* ---------- tokens & helpers ---------- */
const css=getComputedStyle(document.documentElement);
const K=n=>css.getPropertyValue(n).trim();
const COL={fg:K('--fg'),mid:K('--mid'),dim:K('--dim'),faint:K('--faint'),line:K('--line'),line2:K('--line-2'),ble:K('--ble'),warn:K('--warn'),crit:K('--crit'),ok:K('--ok')};
const MONO='"IBM Plex Mono", ui-monospace, Consolas, monospace';
const SANS='"IBM Plex Sans", "Segoe UI", sans-serif';
const REDUCE=matchMedia('(prefers-reduced-motion: reduce)').matches;
const $=s=>document.querySelector(s);
const rnd=(a,b)=>a+Math.random()*(b-a);
const ri=(a,b)=>Math.floor(rnd(a,b+1));
const pick=a=>a[Math.floor(Math.random()*a.length)];
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const h2=n=>n.toString(16).padStart(2,'0').toUpperCase();
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const TAU=Math.PI*2;
function alpha(hex,a){const n=parseInt(hex.slice(1),16);return `rgba(${n>>16},${(n>>8)&255},${n&255},${a})`}
function macBytes(local){const b=Array.from({length:6},()=>ri(0,255));b[0]=local?((b[0]|2)&0xFE):(b[0]&0xFC);return b}
const macStr=b=>b.map(h2).join(':');
function hashAng(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return ((h>>>0)%3600)/3600*TAU}
function fit(c){const r=c.getBoundingClientRect();const d=window.devicePixelRatio||1;const w=Math.max(1,Math.round(r.width*d)),h=Math.max(1,Math.round(r.height*d));if(c.width!==w||c.height!==h){c.width=w;c.height=h}const ctx=c.getContext('2d');ctx.setTransform(d,0,0,d,0,0);return{ctx,w:r.width,h:r.height}}
const ago=ms=>{const s=Math.max(0,Math.round(ms/1000));return s<60?`${s}s`:s<3600?`${Math.floor(s/60)}m ${String(s%60).padStart(2,'0')}s`:`${Math.floor(s/3600)}h ${String(Math.floor(s/60)%60).padStart(2,'0')}m`};

/* ---------- settings ---------- */
const DEF={mode:'',wifiMin:-95,bleMin:-95,edge:-92,trackerMin:10,stale:60,interval:6};
const SET=Object.assign({},DEF,(()=>{try{return JSON.parse(localStorage.getItem('spectra.settings')||'{}')}catch(e){return{}}})());
function saveSet(){try{localStorage.setItem('spectra.settings',JSON.stringify(SET))}catch(e){}}

/* ---------- state ---------- */
const S={mode:'sim',epoch:0,devs:[],byId:new Map(),view:[],wlan:[],ble:[],sel:null,paused:false,started:Date.now()};
const LIVE={available:false,ifaces:null,seq:0,status:null,advRate:0,busy:false,error:null,pendingBle:[],floodAt:0,startedAt:0};
let SIM=null,T=0;

/* ---------- analysis: visibility + flags ---------- */
const FLAG_SEV={'EVIL TWIN':'crit','FOLLOWING':'crit','ADV FLOOD':'warn','NO PAIRING AUTH':'warn','OPEN':'warn','WEP':'warn','LEGACY WPA':'warn','HIDDEN':'info','PROBE LEAK':'info','TRACKER':'info'};
const sev=d=>FLAG_SEV[d.flag]||'ok';
const sevCls=s=>s==='crit'?'c-crit':s==='warn'?'c-warn':'c-mid';
const isWeak=sec=>sec==='OPEN'||sec==='WEP';
const titleCase=s=>s?s.charAt(0)+s.slice(1).toLowerCase():s;

function analyze(){
  const now=Date.now();
  const vis=S.devs.filter(d=>now-d.last<=SET.stale*1000&&d.rssi>=(d.proto==='BLE'?SET.bleMin:SET.wifiMin));
  const visSet=new Set(vis);
  const groups=new Map();
  for(const d of vis)if(d.kind==='AP'&&d.name){if(!groups.has(d.name))groups.set(d.name,[]);groups.get(d.name).push(d)}
  for(const d of S.devs){
    let f=d.hint||null;
    if(d.kind==='AP'){
      const sec=d.sec||'';
      if(sec==='OPEN')f='OPEN';else if(sec==='WEP')f='WEP';else if(sec==='WPA'||/TKIP/.test(sec))f='LEGACY WPA';
      if(!d.name&&!f)f='HIDDEN';
      const g=d.name&&groups.get(d.name);
      if(g&&g.length>1&&isWeak(sec)&&g.some(o=>o!==d&&!isWeak(o.sec)))f='EVIL TWIN';
    }
    if(d.tracker&&!d.hint){const mins=(now-d.first)/60000;f=(!/near owner/i.test(d.tracker)&&mins>=SET.trackerMin)?'FOLLOWING':'TRACKER'}
    if(f!==d.flag){d.flag=f;if(f&&visSet.has(d))flagAlert(d,f)}
  }
  S.view=vis;S.wlan=vis.filter(d=>d.proto==='WLAN');S.ble=vis.filter(d=>d.proto==='BLE');
  if(S.mode==='live'&&LIVE.startedAt&&now-LIVE.startedAt>60000){
    const fresh=S.ble.filter(d=>now-d.first<30000).length;
    if(fresh>25&&now-LIVE.floodAt>30000){LIVE.floodAt=now;addAlert('warn','Possible BLE advert flood',`${fresh} new Bluetooth addresses in 30 s. Spam tools rotate addresses to trigger pairing pop-ups.`);log('ids','tg-r',`flood   ${fresh} new BLE addresses in 30 s`)}
  }
}
function flagAlert(d,f){
  const n=esc(dispName(d)),mins=Math.round((Date.now()-d.first)/60000);
  const M={
    'EVIL TWIN':['crit','Possible evil twin',`"${dispName(d)}" is broadcast both open (${d.mac}) and secured. Don't join the open one.`],
    'FOLLOWING':['crit','Tracker following',`${d.tracker} ${d.mac} has been in range for ${mins} min.`],
    'TRACKER':['info','Tracker nearby',`${d.tracker} ${d.mac} at ${Math.round(d.rssi)} dBm.`],
    'OPEN':['warn','Open network',`"${dispName(d)}" on ch ${d.ch} has no encryption. Anything sent over it can be read nearby.`],
    'WEP':['warn','WEP network',`"${dispName(d)}" uses WEP, which can be broken in minutes.`],
    'LEGACY WPA':['warn','Outdated Wi-Fi security',`"${dispName(d)}" uses ${d.sec}, which has known weaknesses.`],
    'HIDDEN':['info','Hidden network',`${d.mac} on ch ${d.ch} hides its name. Devices that remember it call the name out anyway.`],
    'NO PAIRING AUTH':['warn','Insecure smart lock',`${dispName(d)} allows pairing without authentication.`],
    'ADV FLOOD':['warn','BLE advert flood',`${dispName(d)} is sending hundreds of adverts per second with rotating names.`],
    'PROBE LEAK':['info','Probe leak',`${d.mac} is calling out saved network names.`],
  }[f];
  if(M){addAlert(M[0],M[1],M[2]);log('ids',M[0]==='crit'?'tg-r':M[0]==='warn'?'tg-a':'tg-s',`${f.toLowerCase().padEnd(7)} ${d.mac} ${n}`)}
}
function computeExpo(){let s=8;for(const d of S.view){const v=sev(d);s+=v==='crit'?14:v==='warn'?5:v==='info'?1:0}if(S.mode==='sim'&&SIM)s+=Math.min(14,SIM.deauth*.4);return clamp(Math.round(s),0,100)}

const dispName=d=>d.name||(d.proto==='WLAN'?'<hidden>':'<no name>');
const frac=d=>clamp((-36-d.rssi)/(-36-SET.edge),.05,.98);
const estRange=d=>d.proto==='BLE'?Math.pow(10,(-59-d.rssi)/22):Math.pow(10,(-35-d.rssi)/28);
const fmtRange=m=>m<10?`~${m.toFixed(1)} m`:`~${Math.round(m)} m`;

/* ---------- simulated source ---------- */
const VENDORS=['Espressif','Realtek','MediaTek','Broadcom','Qualcomm','Intel','Murata','Nordic Semi','Silicon Labs','TI'];
const AP_SEED=[
 ['Office_Corp',6,'WPA2',-54,20],['Office_Corp',6,'OPEN',-47,20],['Lobby-Guest',1,'OPEN',-61,20],
 ['Studio_5G',44,'WPA3',-58,80],['HOME-7F2A',11,'WPA2',-71,20],['DIRECT-4410-Printer',6,'WPA2',-66,20],
 ['FreePublicWiFi',11,'OPEN',-74,20],['',1,'WPA2',-69,20],['IoT-Cam-03',3,'WEP',-77,20],
 ['Kirana-5G',149,'WPA3',-64,40],['Meeting_Rm_B',36,'WPA2',-59,20],['Bus_WiFi',1,'WPA2',-83,20],
 ['Library-Public',157,'OPEN',-80,20],['Lab-Mesh',100,'WPA3',-67,80],['Lab-Mesh',11,'WPA3',-63,20],
 ['TV-Cast-9A1',36,'WPA2',-72,20],['Warehouse_AP2',6,'WPA2',-86,20],['NeighbourNet',1,'WPA2 TKIP',-78,20],['Studio_2G',1,'WPA3',-60,20],
];
const BLE_SEED=[
 ['Unknown Tag','TRACKER',-58,null,'Find My (separated)',14],['Band-6 Pro','WATCH',-49],['Buds-X','AUDIO',-55],['iBeacon 3F-02','BEACON',-70],
 ['iBeacon 3F-07','BEACON',-81],['Kitchen TV','TV',-76],['LE-Lock 22','LOCK',-68,'NO PAIRING AUTH'],['Thermo-HT','SENSOR',-79],
 ['','PHONE',-62],['','PHONE',-71],['','PHONE',-84],['ADV-Flood','SPAM',-60,'ADV FLOOD'],['Keyboard K3','HID',-66],
 ['Laptop-ENG07','PC',-73],['Scale-Pro','SENSOR',-88],['FitRing','WATCH',-64],['','UNKNOWN',-90],['Car-Kit 4','AUDIO',-85],
 ['Tag-7Q','TRACKER',-82,null,'Tile',3],['Smart Bulb 2','LIGHT',-74],['','PHONE',-67],['Pulse-Ox','SENSOR',-77],
];
const PROBES=['HomeNet_2019','Hotel_Lux_Guest','AirportFree','Office_Corp','Gym-WiFi','CoffeeBar','Campus-Net','Grandma-WiFi','Clinic_Guest'];

function initSim(){
  const now=Date.now();let n=0;
  SIM={aps:[],stas:[],bles:[],deauth:6,adv:210,frameNo:48211};
  const add=o=>{const d=Object.assign({id:'s'+(++n),ang:rnd(0,TAU),drift:rnd(-.015,.015),phase:rnd(0,TAU),wob:rnd(.15,.8),act:rnd(.2,.6),frames:ri(40,9000),first:now-ri(30,3600)*1000,last:now,hist:[],hint:null,tracker:null,flag:null},o);
    d.rssi=d.base;d.local=!!(d.macB[0]&2);d.mac=macStr(d.macB);for(let i=0;i<90;i++)d.hist.push(d.base+Math.sin(i*.2*d.wob+d.phase)*3+rnd(-1.5,1.5));S.devs.push(d);S.byId.set(d.id,d);return d};
  AP_SEED.forEach(([name,ch,sec,base,bw])=>SIM.aps.push(add({proto:'WLAN',kind:'AP',name,ch,band:ch>14?'5G':'2.4G',sec,base,bw,std:ch>14?'ax':'n',macB:macBytes(false),vendor:pick(VENDORS)})));
  SIM.real=SIM.aps[0];SIM.twin=SIM.aps[1];
  const tw=SIM.twin;tw.macB=SIM.real.macB.slice();tw.macB[5]=(tw.macB[5]+1)&255;tw.mac=macStr(tw.macB);tw.first=now-6*60000;tw.ang=SIM.real.ang+.35;
  for(let i=0;i<8;i++){const ch=pick([1,6,11,36,44]);const d=add({proto:'WLAN',kind:'STA',name:'',ch,band:ch>14?'5G':'2.4G',sec:'—',base:ri(-86,-55),hint:i<2?'PROBE LEAK':null,probes:[pick(PROBES),pick(PROBES),pick(PROBES)],macB:macBytes(Math.random()<.7),vendor:pick(VENDORS),drift:rnd(-.06,.06)});d.name='client '+d.mac.slice(-5);SIM.stas.push(d)}
  BLE_SEED.forEach(([name,kind,base,hint,tracker,mins])=>{const d=add({proto:'BLE',kind,name,ch:null,band:'BLE',sec:kind==='LOCK'?'Legacy':'LE SC',base,hint:hint||null,tracker:tracker||null,macB:macBytes(['PHONE','WATCH','TRACKER','SPAM','AUDIO'].includes(kind)||Math.random()<.4),vendor:pick(VENDORS),drift:kind==='PHONE'?rnd(-.08,.08):kind==='TRACKER'?.025:rnd(-.01,.01)});if(mins)d.first=now-mins*60000;SIM.bles.push(d)});
  SIM.tracker=SIM.bles[0];SIM.tag=SIM.bles.find(b=>b.name==='Tag-7Q');
}
function simTick(){
  const now=Date.now();
  for(const d of S.devs){d.rssi=d.base+Math.sin(T*d.wob+d.phase)*3+rnd(-1.6,1.6);d.hist.push(d.rssi);if(d.hist.length>90)d.hist.shift();d.frames+=ri(0,d.kind==='SPAM'?80:d.kind==='AP'?12:4);d.last=now}
  SIM.deauth=Math.max(0,SIM.deauth*.96);SIM.adv=clamp(SIM.adv*.9+rnd(190,240)*.1,120,600);
}
function simEvent(){
  const r=Math.random(),aps=SIM.aps,stas=SIM.stas,bles=SIM.bles;
  if(r<.24){const a=pick(aps);log('wlan','tg-w',`beacon  ch${String(a.ch).padStart(3)} ${a.mac} ${esc(dispName(a))} ${a.sec} ${Math.round(a.rssi)}`)}
  else if(r<.36){const s=pick(stas);log('wlan','tg-w',`probe   ${s.mac} → "${esc(pick(s.probes))}"`)}
  else if(r<.42){const s=pick(stas),a=pick(aps);log('wlan','tg-w',`data    ${s.mac} ⇄ ${a.mac} ${ri(64,1500)}B`)}
  else if(r<.46){const a=pick(aps.filter(x=>/WPA/.test(x.sec)));log('wlan','tg-w',`eapol   M${ri(1,4)}/4 ${a.mac} "${esc(dispName(a))}"`)}
  else if(r<.68){const b=pick(bles);log('ble','tg-b',`adv_ind ${b.mac} ${b.name?'"'+esc(b.name)+'"':'(no name)'} ch${pick([37,38,39])} ${Math.round(b.rssi)}`)}
  else if(r<.74){const b=pick(bles);log('ble','tg-b',`${pick(['scan_rsp','conn_ind','adv_nonc'])} ${b.mac} ${b.kind.toLowerCase()}`)}
  else if(r<.78){for(let i=0;i<3;i++)log('ble','tg-a',`adv_ind ${macStr(macBytes(true))} "Pair me ${h2(ri(0,255))}" flood`);SIM.adv+=ri(20,60)}
  else if(r<.81){const n=ri(8,40);SIM.deauth+=n;log('ids','tg-r',`deauth  ${n} frames ${SIM.real.mac} → broadcast, reason 7`);if(Math.random()<.5)addAlert('crit','Deauth burst',`${n} deauth frames on ch 6 aimed at Office_Corp clients. Often used to force reconnects to a twin AP.`)}
  else if(r<.88){log('sys','tg-s',pick([`sdr0 sweep ${band==='2g'?'2400–2490':'5150–5850'} MHz, ${N} bins, ${rnd(11,16).toFixed(1)} ms`,`wlan0 hop → ch ${pick([1,6,11,36,44,149])}, dwell 120 ms`,`ble0 scan window 30 ms / interval 40 ms`,`ring buffer ${ri(61,79)}%, pcap rotate in ${ri(2,9)} min`,`classifier: ${S.devs.length} tracks, ${ri(0,3)} merged`]))}
  else if(r<.93){log('ids','tg-r',`tracker ${SIM.tracker.mac} in range ${Math.round((Date.now()-SIM.tracker.first)/60000)} min, Δpos 0 m`)}
  else log('ids','tg-a',`open    "${esc(pick(aps.filter(a=>a.sec==='OPEN')).name)}" ${ri(1,6)} clients unencrypted`);
}
function simFrame(){
  const r=Math.random(),B=[255,255,255,255,255,255],real=SIM.real;let fc,a1,a2,a3,body=[],info,ss=null,rsn=null;
  if(r<.55){const a=pick(SIM.aps);fc=[0x80,0x00];a1=B;a2=a.macB;a3=a.macB;
    body=Array.from({length:8},()=>ri(0,255)).concat([0x64,0x00,a.sec==='OPEN'?0x01:0x11,0x04]);
    const s=[...a.name].map(c=>c.charCodeAt(0));const st=24+body.length+2;body.push(0x00,s.length,...s);ss=[st,st+s.length];
    body.push(0x01,0x08,0x82,0x84,0x8b,0x96,0x0c,0x12,0x18,0x24,0x03,0x01,a.ch);
    if(/WPA/.test(a.sec)){const rs=24+body.length;body.push(0x30,0x14,0x01,0x00,0x00,0x0f,0xac,0x04,0x01,0x00,0x00,0x0f,0xac,0x04,0x01,0x00,0x00,0x0f,0xac,a.sec==='WPA3'?0x08:0x02,a.sec==='WPA3'?0xcc:0x0c,0x00);rsn=[rs,rs+22]}
    info=`<b>802.11 beacon</b> from ${a.mac}<br>SSID "${esc(dispName(a))}", ch ${a.ch}, ${a.sec==='OPEN'?'<span class="c-warn">no RSN (open)</span>':a.sec==='WEP'?'<span class="c-warn">WEP privacy bit</span>':'RSN '+(a.sec==='WPA3'?'SAE, PMF required':'PSK, CCMP')}`}
  else if(r<.85){const s=pick(SIM.stas),p=pick(s.probes);fc=[0x40,0x00];a1=B;a2=s.macB;a3=B;
    const sb=[...p].map(c=>c.charCodeAt(0));ss=[26,26+sb.length];body=[0x00,sb.length,...sb,0x01,0x04,0x02,0x04,0x0b,0x16];
    info=`<b>802.11 probe request</b> from ${s.mac}${s.local?' (random)':''}<br>Asks for "<span class="c-warn">${esc(p)}</span>", a saved network name`}
  else{fc=[0xC0,0x00];a1=B;a2=real.macB;a3=real.macB;body=[0x07,0x00];info=`<b class="c-crit">802.11 deauthentication</b>, spoofed source ${real.mac}<br>Broadcast destination, reason 7`}
  const seq=ri(0,4095)<<4;const bytes=[...fc,0,0,...a1,...a2,...a3,seq&255,seq>>8,...body,ri(0,255),ri(0,255),ri(0,255),ri(0,255)];
  const n=bytes.length;const cls=i=>i<2?'hx-fc':i>=4&&i<22?'hx-ad':ss&&i>=ss[0]&&i<ss[1]?'hx-ss':rsn&&i>=rsn[0]&&i<rsn[1]?'hx-rsn':i>=n-4?'hx-fcs':'';
  SIM.frameNo+=ri(3,90);
  return {bytes,cls,info:info+`<br><span class="mono">${n} bytes · simulated frame</span>`,num:'#'+SIM.frameNo};
}
const SIM_SCRIPTS=[
 ()=>({cmd:'rfwatch status',out:[`sensors   <b>wlan0</b> monitor, <b>ble0</b> scan, <b>sdr0</b> ${band==='2g'?'2.4':'5'} GHz`,`contacts  wi-fi <b>${S.wlan.length}</b>, ble <b>${S.ble.length}</b>`,`flags     <span class="c-crit">${S.view.filter(d=>sev(d)==='crit').length} critical</span>, <span class="c-warn">${S.view.filter(d=>sev(d)==='warn').length} warning</span>`]}),
 ()=>({cmd:'wlan ssid --dupes',out:[`Office_Corp  ${SIM.real.mac}  WPA2  ${Math.round(SIM.real.rssi)}`,`Office_Corp  ${SIM.twin.mac}  <span class="c-crit">OPEN</span>  ${Math.round(SIM.twin.rssi)}`,`security downgrade on same SSID: <span class="c-crit">likely evil twin</span>`]}),
 ()=>({cmd:'ble trackers --since 30m',out:[`${SIM.tracker.mac}  "Unknown Tag"  ${Math.round((Date.now()-SIM.tracker.first)/60000)} min  ${SIM.tracker.flag==='FOLLOWING'?'<span class="c-crit">following</span>':'nearby'}`,`${SIM.tag.mac}  "Tag-7Q"  ${Math.round((Date.now()-SIM.tag.first)/60000)} min  passing`]}),
 ()=>({cmd:'wlan probes --top 4',out:SIM.stas.slice(0,4).map(s=>`${s.mac}  ${s.probes.map(p=>'"'+esc(p)+'"').join(', ')}`)}),
 ()=>({cmd:'ids tail -n 3',out:alerts.slice(0,3).map(a=>`<span class="${a.s==='crit'?'c-crit':a.s==='warn'?'c-warn':'c-dim'}">${a.s}</span>  ${esc(a.title)}`)}),
];

/* ---------- live source ---------- */
const TAGCLS={wlan:'tg-w',ble:'tg-b',ids:'tg-r',sys:'tg-s',hw:'tg-a'};
async function probeLive(){
  if(location.protocol==='file:')return false;
  try{const ctl=new AbortController();const t=setTimeout(()=>ctl.abort(),2500);
    const r=await fetch('api/interfaces',{signal:ctl.signal,cache:'no-store'});clearTimeout(t);
    if(!r.ok||!(r.headers.get('content-type')||'').includes('json'))return false;
    LIVE.ifaces=await r.json();LIVE.available=true;return true}
  catch(e){return false}
}
async function pollLive(){
  if(S.mode!=='live'||LIVE.busy||S.paused)return;
  LIVE.busy=true;const ep=S.epoch;
  try{
    const r=await fetch('api/state?since='+LIVE.seq,{cache:'no-store'});if(!r.ok)throw new Error('HTTP '+r.status);
    const st=await r.json();if(ep!==S.epoch||S.mode!=='live')return;
    applyLive(st);LIVE.error=null;
  }catch(e){if(ep===S.epoch)LIVE.error='The sensor is not responding. Is server/spectra_server.py still running?'}
  finally{LIVE.busy=false;if(ep===S.epoch){analyze();updateStatus();updateLeds();if(!S.sel&&S.view.length)autoSelect()}}
}
function applyLive(st){
  const skew=Date.now()-st.now*1000;
  LIVE.status=st;LIVE.advRate=st.adv_rate;
  const ids=new Set();
  for(const r of st.devices){
    ids.add(r.id);
    let d=S.byId.get(r.id);
    if(!d){d={id:r.id,hist:[],ang:hashAng(r.id),drift:0,phase:hashAng(r.id+'p'),hint:null,flag:null,frames:0,tracker:null};S.byId.set(r.id,d);S.devs.push(d)}
    const prev=d.frames;
    if(r.proto==='WLAN')Object.assign(d,{proto:'WLAN',kind:'AP',name:r.ssid||'',mac:r.bssid,ch:r.ch,band:r.band,freq:r.freq,sec:r.sec,std:r.std,bw:20,vendor:null,local:null,beacon:r.beacon_ms});
    else Object.assign(d,{proto:'BLE',kind:r.kind||'UNKNOWN',name:r.name||'',mac:r.address,ch:null,band:'BLE',sec:'—',tracker:r.tracker||null,vendor:r.vendor||null,local:r.random==null?null:!!r.random,uuids:r.uuids||[],company:r.company||[],tx:r.tx});
    d.rssi=r.rssi;d.first=r.first*1000+skew;d.last=r.last*1000+skew;d.frames=r.count;
    if(d.proto==='BLE'&&prev&&r.count>prev)for(let k=0;k<Math.min(3,r.count-prev);k++)LIVE.pendingBle.push(d.rssi);
  }
  if(ids.size!==S.devs.length){S.devs=S.devs.filter(d=>ids.has(d.id));for(const k of [...S.byId.keys()])if(!ids.has(k))S.byId.delete(k)}
  for(const d of S.devs){d.hist.push(d.rssi);if(d.hist.length>90)d.hist.shift()}
  for(const l of st.logs){
    if(l.kind==='shell'){shellQueue.push({cmd:esc(l.msg),out:l.out.map(esc)});if(shellQueue.length>6)shellQueue.shift()}
    else log(l.tag,TAGCLS[l.tag]||'tg-s',esc(l.msg),new Date(l.t*1000));
  }
  LIVE.seq=st.seq;
  if(LIVE.pendingBle.length>200)LIVE.pendingBle.splice(0,LIVE.pendingBle.length-200);
}
async function postConfig(body){
  try{const r=await fetch('api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();if(!r.ok)throw new Error(j.error||('HTTP '+r.status));
    if(LIVE.ifaces)LIVE.ifaces.config=j;if(LIVE.status)LIVE.status.config=j;LIVE.error=null}
  catch(e){LIVE.error='Could not change the sensor settings: '+e.message}
  updateStatus();
}
async function liveRaw(d){
  try{const r=await fetch('api/raw?id='+encodeURIComponent(d.id),{cache:'no-store'});if(!r.ok)return null;const j=await r.json();return j.hex||''}catch(e){return null}
}

/* ---------- controls ---------- */
const SLIDERS=[
 {id:'wifiMin',label:'Wi-Fi min signal',min:-100,max:-30,step:1,fmt:v=>`${v} dBm`},
 {id:'bleMin',label:'BLE min signal',min:-100,max:-30,step:1,fmt:v=>`${v} dBm`},
 {id:'edge',label:'Radar edge',min:-100,max:-60,step:1,fmt:v=>`${v} dBm`},
 {id:'trackerMin',label:'Tracker alert after',min:1,max:30,step:1,fmt:v=>`${v} min`},
 {id:'stale',label:'Forget after',min:10,max:300,step:5,fmt:v=>`${v} s`,live:true},
 {id:'interval',label:'Wi-Fi scan every',min:3,max:60,step:1,fmt:v=>`${v} s`,live:true},
];
$('#sliders').innerHTML=SLIDERS.map(s=>`<div class="sl" id="w-${s.id}"><div class="top"><label class="lbl" for="sl-${s.id}">${s.label}</label><output id="o-${s.id}" for="sl-${s.id}"></output></div><input type="range" id="sl-${s.id}" min="${s.min}" max="${s.max}" step="${s.step}"></div>`).join('');
function paintSlider(s){const el=$('#sl-'+s.id);const v=SET[s.id];el.value=v;el.style.setProperty('--pct',((v-s.min)/(s.max-s.min)*100)+'%');$('#o-'+s.id).textContent=s.fmt(v)}
SLIDERS.forEach(s=>{
  const el=$('#sl-'+s.id);
  el.addEventListener('input',()=>{SET[s.id]=+el.value;paintSlider(s);saveSet();if(s.id!=='interval'){analyze();renderTable();renderMix();renderExpo()}});
  if(s.id==='interval')el.addEventListener('change',()=>{if(S.mode==='live')postConfig({wifi_interval:SET.interval})});
  paintSlider(s);
});
function updateControls(){
  const live=S.mode==='live';
  $('#mSim').setAttribute('aria-pressed',!live);$('#mLive').setAttribute('aria-pressed',live);
  $('#mLive').disabled=!LIVE.available;$('#mLive').title=LIVE.available?'Scan with this computer':'Start server/spectra_server.py to enable live scanning';
  $('#refreshIf').disabled=!live;
  SLIDERS.forEach(s=>{if(s.live){const off=!live;$('#sl-'+s.id).disabled=off;$('#w-'+s.id).classList.toggle('off',off);$('#w-'+s.id).title=off?'Applies to the live sensor':''}});
  $('#srcTag').textContent=live?'Live sensor':'Simulated feed';
  $('#footSrc').textContent=live?'Live data from this computer · never stored':'Simulated data · training mode';
  $('#chanMeta').textContent=live?'AP density (est.)':'airtime %';
  $('#specNote').innerHTML=live?'<span class="c-warn">Estimated from scan results, no SDR</span>':'RBW <b>176 kHz</b>';
  $('#wNote').textContent=live?'Bearing not measured: position is range only':'';
  fillSelects();
}
function fillSelects(){
  const w=$('#selW'),b=$('#selB');
  if(S.mode!=='live'||!LIVE.ifaces){w.innerHTML='<option>Simulated wlan0</option>';b.innerHTML='<option>Simulated ble0</option>';w.disabled=b.disabled=true;return}
  const I=LIVE.ifaces,cfg=(LIVE.status&&LIVE.status.config)||I.config||{};
  w.innerHTML='<option value="">Off</option>'+I.wifi.interfaces.map(i=>`<option value="${esc(i.id)}">${esc(i.name)} (${esc(i.state)})</option>`).join('');
  b.innerHTML='<option value="">Off</option>'+I.ble.adapters.map(a=>`<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  w.value=cfg.wifi_iface||'';b.value=cfg.ble_adapter||'';
  w.disabled=!I.wifi.interfaces.length;b.disabled=!I.ble.adapters.length;
}
$('#selW').onchange=e=>postConfig({wifi_iface:e.target.value||null});
$('#selB').onchange=e=>postConfig({ble_adapter:e.target.value||null});
$('#refreshIf').onclick=async()=>{await probeLive();fillSelects();updateStatus()};
$('#mSim').onclick=()=>setMode('sim');
$('#mLive').onclick=()=>{if(LIVE.available)setMode('live')};

function updateStatus(){
  const el=$('#srcStatus');
  if(S.mode==='sim'){el.innerHTML=LIVE.available?'Showing generated data. Switch to <b>Live sensor</b> to scan with this computer.':'Showing generated data. To scan for real, run <code>python server/spectra_server.py</code> and open the address it prints.';return}
  if(LIVE.error){el.innerHTML=`<span class="err">${esc(LIVE.error)}</span>`;return}
  const st=LIVE.status;if(!st){el.textContent='Connecting to the sensor…';return}
  const w=st.wifi,b=st.ble,parts=[];
  if(w.state==='off')parts.push('Wi-Fi off');
  else if(w.state==='error')parts.push(`<span class="err">Wi-Fi: ${esc(w.error)}${w.hint?' '+esc(w.hint):''}</span>`);
  else parts.push(`Wi-Fi <b>${w.count}</b> BSS, ${w.last_scan?`last scan ${Math.max(0,Math.round(st.now-w.last_scan))} s ago`:'first scan running'}`);
  if(b.state==='off')parts.push('BLE off');
  else if(b.state==='error')parts.push(`<span class="err">BLE: ${esc(b.error)}${b.hint?' '+esc(b.hint):''}</span>`);
  else parts.push(`BLE ${b.state==='ok'?'scanning':esc(b.state)}, <b>${st.adv_rate}</b> adverts/s`);
  el.innerHTML=parts.join(' · ');
}
function updateLeds(){
  const set=(id,c,t)=>{const e=$(id);e.className='led'+(c?' '+c:'');e.title=t};
  if(S.mode==='sim'){set('#ledW','','Simulated');set('#ledB','','Simulated');set('#ledS','','Simulated');return}
  const st=LIVE.status;if(!st||LIVE.error){set('#ledW','wait','Waiting');set('#ledB','wait','Waiting');set('#ledS','off','No SDR');return}
  const m=s=>s==='ok'?'':s==='error'?'err':s==='off'?'off':'wait';
  set('#ledW',m(st.wifi.state==='scanning'&&st.wifi.last_scan?'ok':st.wifi.state),'Wi-Fi: '+st.wifi.state);
  set('#ledB',m(st.ble.state),'BLE: '+st.ble.state);
  set('#ledS','off','No SDR: the spectrum is estimated from scan results');
}

/* ---------- mode switching ---------- */
function setMode(m){
  S.mode=m;S.epoch++;SET.mode=m;saveSet();
  S.devs=[];S.byId.clear();S.view=[];S.wlan=[];S.ble=[];S.sel=null;
  alerts.length=0;renderAlerts();logEl.innerHTML='';shEl.innerHTML='';shellQueue.length=0;
  LIVE.seq=0;LIVE.status=null;LIVE.error=null;LIVE.pendingBle.length=0;LIVE.startedAt=0;
  Object.keys(util).forEach(c=>util[c]=0);
  if(m==='sim'){initSim();analyze();for(let i=0;i<40;i++)simEvent();autoSelect()}
  else{LIVE.startedAt=Date.now();postConfig({wifi_interval:SET.interval});pollLive()}
  TEL=m==='sim'?TEL_SIM():TEL_LIVE();renderTelTiles();
  resetWF();updateControls();updateStatus();updateLeds();
  renderTable();renderMix();renderExpo();renderFrame();renderDossier();
}
function autoSelect(){
  const rank={crit:0,warn:1,info:2,ok:3};
  const c=S.view.slice().sort((a,b)=>rank[sev(a)]-rank[sev(b)]||b.rssi-a.rssi)[0];
  if(c)select(c.id);
}

/* ---------- radar ---------- */
let sweepW=0,sweepB=1.7;
function drawRadar(c,list,sweep,base,period){
  const {ctx,w,h}=fit(c);if(w<20)return;ctx.clearRect(0,0,w,h);
  const cx=w/2,cy=h/2,R=Math.min(w,h)/2-26;
  ctx.lineWidth=1;
  for(let i=1;i<=4;i++){ctx.strokeStyle=alpha(COL.fg,i===4?.22:.08);ctx.beginPath();ctx.arc(cx,cy,R*i/4,0,TAU);ctx.stroke()}
  ctx.strokeStyle=alpha(COL.fg,.06);
  for(let a=0;a<6;a++){const an=a*Math.PI/6;ctx.beginPath();ctx.moveTo(cx-Math.cos(an)*R,cy-Math.sin(an)*R);ctx.lineTo(cx+Math.cos(an)*R,cy+Math.sin(an)*R);ctx.stroke()}
  for(let a=0;a<360;a+=10){const an=(a-90)*Math.PI/180,l=a%30===0?6:3;ctx.strokeStyle=alpha(COL.fg,a%30===0?.35:.15);ctx.beginPath();ctx.moveTo(cx+Math.cos(an)*R,cy+Math.sin(an)*R);ctx.lineTo(cx+Math.cos(an)*(R+l),cy+Math.sin(an)*(R+l));ctx.stroke()}
  ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textAlign='center';ctx.textBaseline='middle';
  for(let a=0;a<360;a+=30){const an=(a-90)*Math.PI/180;ctx.fillText(String(a).padStart(3,'0'),cx+Math.cos(an)*(R+16),cy+Math.sin(an)*(R+16))}
  ctx.textAlign='left';ctx.fillStyle=COL.faint;
  for(let i=1;i<=4;i++)ctx.fillText(`${Math.round(-36+(SET.edge+36)*i/4)} dBm`,cx+4,cy-R*i/4+8);
  const sa=sweep-Math.PI/2;
  if(!REDUCE&&ctx.createConicGradient){const trail=.9,s1=trail/TAU;const cg=ctx.createConicGradient(sa-trail,cx,cy);cg.addColorStop(0,alpha(base,0));cg.addColorStop(s1,alpha(base,.09));cg.addColorStop(Math.min(1,s1+.0005),alpha(base,0));cg.addColorStop(1,alpha(base,0));ctx.fillStyle=cg;ctx.beginPath();ctx.arc(cx,cy,R,0,TAU);ctx.fill();
    ctx.strokeStyle=alpha(base,.45);ctx.beginPath();ctx.moveTo(cx,cy);ctx.lineTo(cx+Math.cos(sa)*R,cy+Math.sin(sa)*R);ctx.stroke()}
  const labels=[];
  for(const d of list){
    const fr=frac(d),an=d.ang-Math.PI/2,x=cx+Math.cos(an)*R*fr,y=cy+Math.sin(an)*R*fr;d._x=x;d._y=y;
    const dd=((sweep-d.ang)%TAU+TAU)%TAU;
    const a=REDUCE?1:.3+.7*Math.exp(-dd*1.1);
    const col=d.proto==='BLE'?(sev(d)==='crit'?COL.crit:sev(d)==='warn'?COL.warn:COL.ble):(sev(d)==='crit'?COL.crit:sev(d)==='warn'?COL.warn:COL.fg);
    const s=sev(d),sta=d.kind==='STA';
    ctx.globalAlpha=sta&&s==='ok'?a*.55:a;ctx.fillStyle=sta&&s==='ok'?COL.mid:col;
    ctx.beginPath();ctx.arc(x,y,sta?1.6:2.4,0,TAU);ctx.fill();
    if(s==='crit'){ctx.strokeStyle=col;ctx.beginPath();ctx.arc(x,y,5.5,0,TAU);ctx.stroke()}
    ctx.globalAlpha=1;
    if(s==='crit'||s==='warn'||d.id===S.sel)labels.push({d,x,y});
  }
  ctx.textBaseline='middle';
  for(const L of labels.slice(0,14)){const right=L.x<cx+R*.45,ox=right?9:-9;ctx.textAlign=right?'left':'right';
    ctx.font=`10px ${SANS}`;ctx.fillStyle=L.d.id===S.sel?COL.fg:alpha(COL.fg,.8);ctx.fillText(dispName(L.d).slice(0,18),L.x+ox,L.y-6);
    ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.fillText(`${Math.round(L.d.rssi)} dBm`,L.x+ox,L.y+6)}
  const sd=list.find(d=>d.id===S.sel);
  if(sd){const x=sd._x,y=sd._y;ctx.strokeStyle=COL.fg;ctx.strokeRect(x-7.5,y-7.5,15,15);ctx.setLineDash([2,4]);ctx.strokeStyle=alpha(COL.fg,.25);ctx.beginPath();ctx.moveTo(cx,cy);ctx.lineTo(x,y);ctx.stroke();ctx.setLineDash([])}
  ctx.fillStyle=COL.fg;ctx.fillRect(cx-1.5,cy-1.5,3,3);
  ctx.font=`9.5px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textBaseline='top';ctx.textAlign='left';ctx.fillText(`${list.length} contacts`,0,0);
  ctx.textAlign='right';ctx.fillText(`sweep ${String(Math.round(((sweep%TAU)+TAU)%TAU*180/Math.PI)).padStart(3,'0')}°`,w,0);
  ctx.textBaseline='bottom';ctx.textAlign='left';ctx.fillText(`edge ${SET.edge} dBm`,0,h);ctx.textAlign='right';
  ctx.fillText(S.mode==='live'?'range from RSSI':REDUCE?'sweep held':`sweep ${period}s`,w,h);
}
function pickAt(c,list,e){const r=c.getBoundingClientRect();const x=e.clientX-r.left,y=e.clientY-r.top;let best=null,bd=16;for(const d of list){const dd=Math.hypot((d._x??-99)-x,(d._y??-99)-y);if(dd<bd){bd=dd;best=d}}if(best)select(best.id)}
$('#rw').addEventListener('click',e=>pickAt($('#rw'),S.wlan,e));
$('#rb').addEventListener('click',e=>pickAt($('#rb'),S.ble,e));

/* ---------- spectrum & waterfall ---------- */
const N=512,ROWS=240,ROW_DT=.06;
const BANDS={'2g':[2400,2490],'5g':[5150,5850]};
let band='2g';
const wfc=document.createElement('canvas');wfc.width=N;wfc.height=ROWS;const wctx=wfc.getContext('2d');
const rowImg=wctx.createImageData(N,1);
const avg=new Float32Array(N).fill(-97),peak=new Float32Array(N).fill(-97);
const LUT=(()=>{const st=[[0,[0,0,0]],[.28,[12,14,18]],[.46,[38,46,58]],[.62,[96,112,128]],[.78,[205,207,204]],[.9,[226,162,60]],[1,[255,236,214]]];const o=new Uint8ClampedArray(256*3);for(let i=0;i<256;i++){const t=i/255;let k=0;while(k<st.length-2&&t>st[k+1][0])k++;const [t0,c0]=st[k],[t1,c1]=st[k+1];const u=(t-t0)/(t1-t0);for(let j=0;j<3;j++)o[i*3+j]=c0[j]+(c1[j]-c0[j])*u}return o})();
let mw=0;
function centre(d){if(d.freq)return d.freq;if(d.band==='2.4G')return 2407+5*d.ch;return 5000+5*d.ch+(d.bw===40?10:d.bw===80?30:0)}
function inBand(d){return band==='2g'?d.band==='2.4G':d.band==='5G'}
function specRow(){
  const [f0,f1]=BANDS[band],span=f1-f0,row=new Float32Array(N);
  const live=S.mode==='live';
  for(let i=0;i<N;i++)row[i]=-97+Math.random()*(live?2:5)+(!live&&Math.random()<.006?8:0);
  const em=[];
  for(const d of S.wlan){
    if(d.kind!=='AP'||!inBand(d))continue;
    if(live){em.push({fc:centre(d),bw:d.bw||20,lvl:d.rssi+rnd(-1.5,1.5)});continue}
    d.act=clamp(d.act+rnd(-.06,.06),.05,.7);
    if(Math.random()<d.act*.55)em.push({fc:centre(d),bw:d.bw,lvl:d.rssi+2+rnd(-5,2)});
    else if(Math.random()<.07)em.push({fc:centre(d),bw:d.bw,lvl:d.rssi-6});
  }
  if(band==='2g'){
    if(live){for(let k=0;k<3&&LIVE.pendingBle.length;k++)em.push({fc:pick([2402,2426,2480]),bw:2,lvl:LIVE.pendingBle.shift()+4})}
    else{
      for(const d of S.ble){if(Math.random()<(d.kind==='SPAM'?.6:.09))em.push({fc:pick([2402,2426,2480]),bw:2,lvl:d.rssi+6});
        if(['WATCH','AUDIO','HID'].includes(d.kind)&&Math.random()<.22){const k=ri(0,36);em.push({fc:2404+2*k+(k>=11?2:0),bw:2,lvl:d.rssi+4})}}
      if(mw>0){em.push({fc:2452+Math.sin(T*1.7)*9,bw:10,lvl:-46+rnd(-4,3)});mw-=ROW_DT}else if(Math.random()<.002)mw=rnd(2,4);
    }
  }
  for(const e of em){const half=e.bw/2,sk=half*1.35;const i0=Math.max(0,Math.floor((e.fc-sk-f0)/span*N)),i1=Math.min(N-1,Math.ceil((e.fc+sk-f0)/span*N));
    for(let i=i0;i<=i1;i++){const f=f0+span*i/N,df=Math.abs(f-e.fc);const v=df<half*.88?e.lvl+rnd(-2.5,1):e.lvl-(df-half*.88)/(half*.47+.1)*16;if(v>row[i])row[i]=v}}
  return row;
}
function pushRow(){
  const row=specRow();
  for(let i=0;i<N;i++){avg[i]=avg[i]*.55+row[i]*.45;peak[i]=Math.max(peak[i]-.18,row[i])}
  wctx.drawImage(wfc,0,1);
  const D=rowImg.data;for(let i=0;i<N;i++){const idx=clamp(((row[i]+100)/68*255)|0,0,255);D[i*4]=LUT[idx*3];D[i*4+1]=LUT[idx*3+1];D[i*4+2]=LUT[idx*3+2];D[i*4+3]=255}
  wctx.putImageData(rowImg,0,0);
}
function resetWF(){wctx.fillStyle='#000';wctx.fillRect(0,0,N,ROWS);avg.fill(-97);peak.fill(-97);if(S.mode==='sim')for(let i=0;i<ROWS;i++){T+=ROW_DT*.2;pushRow()}}
let hoverF=null;
const PL=34,PR=2;
function fxToX(f,w){const [f0,f1]=BANDS[band];return PL+(f-f0)/(f1-f0)*(w-PL-PR)}
function drawSpectrum(){
  const c=$('#spec');const {ctx,w,h}=fit(c);if(w<20)return;ctx.clearRect(0,0,w,h);
  const top=16,bot=h-16,L=PL,Rr=w-PR,lo=-100,hi=-35;const yv=v=>top+(hi-v)/(hi-lo)*(bot-top);
  ctx.font=`9px ${MONO}`;ctx.textBaseline='middle';ctx.textAlign='right';
  for(let v=-40;v>=-100;v-=20){const y=yv(v);ctx.strokeStyle=alpha(COL.fg,.06);ctx.beginPath();ctx.moveTo(L,y);ctx.lineTo(Rr,y);ctx.stroke();ctx.fillStyle=COL.dim;ctx.fillText(v,L-6,y)}
  const [f0,f1]=BANDS[band];
  ctx.textAlign='center';ctx.textBaseline='top';
  const marks=band==='2g'?[1,6,11].map(c=>[2407+5*c,String(c)]):[36,52,100,116,132,149,165].map(c=>[5000+5*c,String(c)]);
  for(const [f,l] of marks){const x=fxToX(f,w);ctx.strokeStyle=alpha(COL.fg,.08);ctx.beginPath();ctx.moveTo(x,top);ctx.lineTo(x,bot);ctx.stroke();ctx.fillStyle=COL.mid;ctx.fillText('ch '+l,x,0)}
  if(band==='2g')for(const f of [2402,2426,2480]){const x=fxToX(f,w);ctx.fillStyle=COL.ble;ctx.fillRect(x-.5,bot-4,1,4)}
  ctx.fillStyle=COL.dim;ctx.textBaseline='bottom';
  for(const f of (band==='2g'?[2400,2420,2440,2460,2480]:[5200,5400,5600,5800]))ctx.fillText(f,fxToX(f,w),h);
  const X=i=>L+i/(N-1)*(Rr-L);
  ctx.beginPath();ctx.moveTo(X(0),bot);for(let i=0;i<N;i++)ctx.lineTo(X(i),yv(clamp(avg[i],lo,hi)));ctx.lineTo(X(N-1),bot);ctx.closePath();ctx.fillStyle=alpha(COL.fg,.05);ctx.fill();
  ctx.beginPath();for(let i=0;i<N;i++){const y=yv(clamp(peak[i],lo,hi));i?ctx.lineTo(X(i),y):ctx.moveTo(X(i),y)}ctx.strokeStyle=alpha(COL.warn,.45);ctx.stroke();
  ctx.beginPath();for(let i=0;i<N;i++){const y=yv(clamp(avg[i],lo,hi));i?ctx.lineTo(X(i),y):ctx.moveTo(X(i),y)}ctx.strokeStyle=alpha(COL.fg,.9);ctx.stroke();
  let pi=0;for(let i=1;i<N;i++)if(avg[i]>avg[pi])pi=i;
  const pf=f0+(f1-f0)*pi/N;ctx.fillStyle=COL.fg;ctx.fillRect(X(pi)-2,yv(clamp(avg[pi],lo,hi))-8,4,4);
  $('#pk').textContent=avg[pi]>-90?`${pf.toFixed(1)} MHz  ${avg[pi].toFixed(0)} dBm`:'—';
  if(hoverF!=null){const x=fxToX(hoverF,w);ctx.strokeStyle=alpha(COL.fg,.4);ctx.beginPath();ctx.moveTo(x,top);ctx.lineTo(x,bot);ctx.stroke()}
}
function drawWF(){
  const c=$('#wf');const {ctx,w,h}=fit(c);if(w<20)return;ctx.clearRect(0,0,w,h);
  ctx.imageSmoothingEnabled=true;ctx.drawImage(wfc,PL,0,w-PL-PR,h);
  ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textAlign='right';ctx.textBaseline='middle';
  const secs=ROWS*ROW_DT;
  for(let s=0;s<=secs;s+=3){const y=s/secs*h;ctx.fillText(s?`-${s}s`:'now',PL-6,clamp(y,6,h-6))}
  if(hoverF!=null){const x=fxToX(hoverF,w);ctx.strokeStyle=alpha(COL.fg,.45);ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();ctx.setLineDash([])}
  ctx.strokeStyle=COL.line;ctx.strokeRect(PL+.5,.5,w-PL-PR-1,h-1);
}
function hover(e){const r=e.currentTarget.getBoundingClientRect();const x=e.clientX-r.left;const [f0,f1]=BANDS[band];const f=f0+(x-PL)/(r.width-PL-PR)*(f1-f0);if(f<f0||f>f1){hoverF=null;$('#cur').textContent='—';return}hoverF=f;const i=clamp(Math.round((f-f0)/(f1-f0)*N),0,N-1);let ch='';if(band==='2g'){const c2=Math.round((f-2407)/5);if(c2>=1&&c2<=13)ch=`  ch ${c2}`}else ch=`  ch ${Math.round((f-5000)/5)}`;$('#cur').textContent=`${f.toFixed(1)} MHz  ${avg[i].toFixed(0)} dBm${ch}`}
for(const id of ['#spec','#wf']){$(id).addEventListener('pointermove',hover);$(id).addEventListener('pointerleave',()=>{hoverF=null;$('#cur').textContent='—'})}
function setBand(b){band=b;$('#b2').setAttribute('aria-pressed',b==='2g');$('#b5').setAttribute('aria-pressed',b==='5g');resetWF()}
$('#b2').onclick=()=>setBand('2g');$('#b5').onclick=()=>setBand('5g');

/* ---------- channel load ---------- */
const CH24=[1,2,3,4,5,6,7,8,9,10,11,12,13],CH5=[36,40,44,48,52,100,116,149,153,157,161];
const util={};CH24.concat(CH5).forEach(c=>util[c]=0);
function tickUtil(){
  const live=S.mode==='live',aps=S.wlan.filter(a=>a.kind==='AP');
  const wgt=a=>live?(a.rssi>-60?1:a.rssi>-75?.6:.3):a.act*(a.rssi>-70?1.35:.7);
  for(const c of CH24){let t=live?0:4;for(const a of aps)if(a.band==='2.4G'){const o=Math.max(0,1-Math.abs(a.ch-c)/4.2);t+=o*wgt(a)*28}util[c]+=(clamp(t+(live?0:rnd(-6,6)),0,98)-util[c])*(live?.5:.25)}
  for(const c of CH5){let t=live?0:3;for(const a of aps)if(a.band==='5G'){const lo=a.ch,hi=a.ch+((a.bw||20)/5)-4;if(c>=lo&&c<=hi)t+=wgt(a)*(live?35:45)}util[c]+=(clamp(t+(live?0:rnd(-5,5)),0,98)-util[c])*(live?.5:.25)}
}
function drawChan(){
  const c=$('#chan');const {ctx,w,h}=fit(c);if(w<20)return;ctx.clearRect(0,0,w,h);
  const all=CH24.length+CH5.length,gap=12,top=18,bot=h-18,L=28;const bw=(w-L-gap)/all;
  ctx.font=`9px ${MONO}`;ctx.textBaseline='middle';ctx.textAlign='right';ctx.fillStyle=COL.dim;
  for(const p of [0,50,100]){const y=bot-(bot-top)*p/100;ctx.fillText(p,L-6,y);ctx.strokeStyle=alpha(COL.fg,p===0?.2:.06);ctx.beginPath();ctx.moveTo(L,y);ctx.lineTo(w,y);ctx.stroke()}
  let i=0;
  const draw=(ch,x)=>{const u=util[ch],bh=(bot-top)*u/100,bx=x+1.5,bww=Math.max(1,bw-3);ctx.fillStyle=alpha(COL.fg,.05);ctx.fillRect(bx,top,bww,bot-top);ctx.fillStyle=u>80?COL.crit:u>60?COL.warn:COL.mid;ctx.fillRect(bx,bot-bh,bww,bh);
    ctx.fillStyle=COL.dim;ctx.textAlign='center';ctx.textBaseline='top';ctx.fillText(ch,x+bw/2,bot+5)};
  for(const ch of CH24){draw(ch,L+i*bw);i++}
  const sx=L+i*bw+gap/2;ctx.strokeStyle=COL.line2;ctx.beginPath();ctx.moveTo(sx,top);ctx.lineTo(sx,bot+16);ctx.stroke();
  for(const ch of CH5){draw(ch,L+i*bw+gap);i++}
  ctx.font=`10px ${SANS}`;ctx.textAlign='left';ctx.textBaseline='top';ctx.fillStyle=COL.mid;ctx.fillText('2.4 GHz',L,0);ctx.fillText('5 GHz',sx+8,0);
}

/* ---------- telemetry ---------- */
const TEL_SIM=()=>[
 {k:'Frames/s',v:1120,step:t=>clamp(t.v+rnd(-70,70),700,1600)},
 {k:'BLE adverts/s',v:210,step:()=>SIM.adv},
 {k:'Deauth/min',v:6,col:COL.crit,step:()=>Math.round(SIM.deauth)},
 {k:'Noise floor',u:'dBm',v:-95,step:noiseFloor},
 {k:'Probe req/s',v:34,step:t=>clamp(t.v+rnd(-5,5),8,80)},
 {k:'Handshakes',u:'total',v:17,step:t=>t.v+(Math.random()<.08?1:0)},
];
const TEL_LIVE=()=>[
 {k:'Wi-Fi BSS',v:0,step:()=>S.wlan.length},
 {k:'BLE devices',v:0,step:()=>S.ble.length},
 {k:'BLE adverts/s',v:0,step:()=>LIVE.advRate||0},
 {k:'Wi-Fi scan time',u:'s',v:0,step:()=>(LIVE.status&&LIVE.status.wifi.scan_s)||0},
 {k:'New in last min',v:0,step:()=>S.view.filter(d=>Date.now()-d.first<60000).length},
 {k:'Strongest',u:'dBm',v:-100,step:()=>S.view.length?Math.round(Math.max(...S.view.map(d=>d.rssi))):-100},
];
function noiseFloor(){const a=Array.from(avg).sort((x,y)=>x-y);let s=0;for(let i=0;i<50;i++)s+=a[i];return Math.round(s/50*10)/10}
let TEL=TEL_SIM();
function renderTelTiles(){TEL.forEach(t=>{t.hist=Array.from({length:60},()=>t.v)});$('#tel').innerHTML=TEL.map((t,i)=>`<div class="tile"><div class="lbl">${t.k}</div><div class="v" id="tv${i}">—</div><canvas id="tc${i}"></canvas></div>`).join('')}
function tickTel(){TEL.forEach((t,i)=>{t.v=t.step(t);t.hist.push(t.v);t.hist.shift();const fmt=Math.abs(t.v)>=100||Number.isInteger(t.v)?Math.round(t.v):t.v.toFixed(1);$('#tv'+i).innerHTML=`${fmt}${t.u?`<small>${t.u}</small>`:''}`;spark($('#tc'+i),t.hist,t.col||COL.mid)})}
function spark(c,data,col){const {ctx,w,h}=fit(c);if(w<10)return;ctx.clearRect(0,0,w,h);let mn=Infinity,mx=-Infinity;for(const v of data){if(v<mn)mn=v;if(v>mx)mx=v}if(mx-mn<1e-6){mx+=1;mn-=1}const X=i=>i/(data.length-1)*(w-4),Y=v=>h-2-(v-mn)/(mx-mn)*(h-4);
  ctx.beginPath();data.forEach((v,i)=>i?ctx.lineTo(X(i),Y(v)):ctx.moveTo(X(i),Y(v)));ctx.strokeStyle=col;ctx.lineWidth=1;ctx.stroke();
  ctx.fillStyle=COL.fg;ctx.beginPath();ctx.arc(X(data.length-1),Y(data[data.length-1]),1.8,0,TAU);ctx.fill()}

/* ---------- event stream ---------- */
const logEl=$('#log');
const ts=d=>(d||new Date()).toISOString().slice(11,23);
function line(el,html,max=140){const near=el.scrollHeight-el.scrollTop-el.clientHeight<40;const div=document.createElement('div');div.className='ln';div.innerHTML=html;el.appendChild(div);while(el.children.length>max)el.firstChild.remove();if(near)el.scrollTop=el.scrollHeight}
function log(tag,cls,msg,when){line(logEl,`<span class="t">${ts(when)}</span> <span class="tag2 ${cls}">${esc(tag)}</span> ${msg}`)}

/* ---------- alerts ---------- */
const alerts=[];
const SVN={crit:'Critical',warn:'Warning',info:'Info'};
function addAlert(s,title,detail){const ex=alerts.find(a=>a.title===title);if(ex){ex.n++;ex.t=new Date();ex.detail=detail;alerts.splice(alerts.indexOf(ex),1);alerts.unshift(ex)}else alerts.unshift({s,title,detail,t:new Date(),n:1});alerts.sort((a,b)=>({crit:0,warn:1,info:2}[a.s]-{crit:0,warn:1,info:2}[b.s])||b.t-a.t);if(alerts.length>12)alerts.pop();renderAlerts()}
function renderAlerts(){$('#alerts').innerHTML=alerts.length?alerts.map(a=>`<div class="al ${a.s}"><div class="h"><b>${esc(a.title)}</b><span>${a.n>1?`×${a.n} · `:''}${a.t.toISOString().slice(11,19)}</span></div><div class="sv ${a.s==='crit'?'c-crit':a.s==='warn'?'c-warn':'c-dim'}">${SVN[a.s]}</div><p>${esc(a.detail)}</p></div>`).join(''):'<p class="c-dim">No threats yet.</p>';$('#alN').textContent=alerts.length}

/* ---------- table ---------- */
let filt='ALL';
document.querySelectorAll('[data-f]').forEach(b=>b.onclick=()=>{filt=b.dataset.f;document.querySelectorAll('[data-f]').forEach(x=>x.setAttribute('aria-pressed',x===b));renderTable()});
function renderTable(){
  let L=S.view.slice();if(filt==='WLAN')L=L.filter(d=>d.proto==='WLAN');if(filt==='BLE')L=L.filter(d=>d.proto==='BLE');if(filt==='FLAG')L=L.filter(d=>d.flag);
  const rank={crit:0,warn:1,info:2,ok:3};L.sort((a,b)=>rank[sev(a)]-rank[sev(b)]||b.rssi-a.rssi);
  const wrap=$('.tabwrap'),top=wrap.scrollTop;
  $('#tb').innerHTML=L.length?L.map(d=>{const s=sev(d),p=clamp((d.rssi+95)/60,0,1);const bc=s==='crit'?'var(--crit)':s==='warn'?'var(--warn)':d.proto==='BLE'?'var(--ble)':'var(--mid)';
    return `<tr data-id="${esc(d.id)}" class="${s}${d.id===S.sel?' sel':''}"><td><span class="${d.proto==='BLE'?'c-ble':''}">${d.proto==='BLE'?'BLE':'Wi-Fi'}</span> <span class="c-dim">${esc(d.kind.toLowerCase())}</span></td><td class="nm">${esc(dispName(d))}</td><td>${esc(d.mac)}</td><td>${d.proto==='BLE'?'adv':d.ch}</td><td class="${isWeak(d.sec)||/TKIP|Legacy|^WPA$/.test(d.sec)?'c-warn':''}">${esc(d.sec)}</td><td><span class="bar"><i style="width:${(p*100).toFixed(0)}%;background:${bc}"></i></span>${Math.round(d.rssi)}</td><td>${fmtRange(estRange(d))}</td><td>${d.flag?`<span class="flag ${sevCls(s)}">${titleCase(d.flag)}</span>`:'<span class="c-dim">—</span>'}</td></tr>`}).join('')
    :`<tr><td colspan="8" class="c-dim">${S.mode==='live'?'No contacts above the signal thresholds yet.':'No contacts.'}</td></tr>`;
  wrap.scrollTop=top;
}
$('#tb').addEventListener('click',e=>{const tr=e.target.closest('tr[data-id]');if(tr)select(tr.dataset.id)});

/* ---------- contact detail ---------- */
const NOTES={
 'EVIL TWIN':'Same name as a secured network, but open. A phone set to auto-join could hand its traffic to whoever runs this access point. Check the security type before connecting, and forget networks you no longer use.',
 'OPEN':'Traffic on an open network is not encrypted at the Wi-Fi layer. Use a VPN, stick to HTTPS, and don\'t log in to anything important here.',
 'WEP':'WEP can be cracked in minutes with free tools. Anything on this network should move to WPA2 or WPA3.',
 'LEGACY WPA':'WPA and TKIP are outdated and have known weaknesses. If this is your network, switch it to WPA2-AES or WPA3.',
 'HIDDEN':'Hidden networks are still visible to scanners, and every device that remembers one calls out its name wherever it goes.',
 'FOLLOWING':'This tracker has stayed in range longer than your tracker threshold. If you are moving and it keeps showing up, check bags, coats and the car, and run your phone\'s tracker scan.',
 'TRACKER':'A tracker is within range. Short sightings are usually someone walking past. It is flagged as following if it stays longer than your tracker threshold.',
 'NO PAIRING AUTH':'This lock accepts connections without authenticated pairing. Update its firmware and check the maker\'s security notes.',
 'ADV FLOOD':'Hundreds of adverts per second with rotating names. That pattern matches BLE spam tools that trigger fake pairing pop-ups. Decline pairing requests you didn\'t start.',
 'PROBE LEAK':'This client is calling out the names of networks it has saved, which reveals places its owner has been. Forgetting old networks stops this.',
};
function noteFor(d){
  if(d.flag)return NOTES[d.flag];
  if(d.kind==='AP'){const s=d.sec||'';if(/ENT/.test(s))return 'Enterprise login (802.1X). If your device warns about the server certificate, don\'t accept it blindly.';if(s==='WPA2/3')return 'Transition mode: WPA3 devices get WPA3, older devices fall back to WPA2.';if(/WPA3/.test(s))return 'Strong setup. WPA3 with protected management frames resists deauth attacks and offline password guessing.';if(s==='OWE')return 'Enhanced Open: traffic is encrypted without a password, but there is no way to check who runs the network.';return 'Standard WPA2. Fine with a long passphrase; a short one can be guessed offline from a captured handshake.'}
  if(d.proto==='WLAN')return 'Client device. No saved-network leaks seen from it in this session.';
  if(d.local===true)return 'Normal advertising with a random address, which makes this device harder to track over time.';
  if(d.local===false)return 'Fixed public address. Anyone with a scanner can recognise this device again in other places.';
  return 'The adapter did not report whether this address is random or public.';
}
function select(id){S.sel=id;renderTable();renderDossier();if(S.mode==='live')renderFrame()}
function renderDossier(){
  const d=S.byId.get(S.sel);if(!d){$('#dos').innerHTML='<p class="c-dim">Click a contact on a radar or in the table.</p>';return}
  const s=sev(d),now=Date.now();
  const cells=[
   ['Address',d.mac],['Address type',d.local===true?'Random':d.local===false?'Public':'Unknown'],['Vendor',d.vendor||(d.local?'Unknown (random)':'Unknown')],
   [d.proto==='BLE'?'Channels':'Channel',d.proto==='BLE'?'37 / 38 / 39':`${d.ch} · ${d.band}${d.std?' · 802.11'+d.std:''}`],[d.proto==='BLE'?'Tracker':'Security',d.proto==='BLE'?(d.tracker||'—'):d.sec],['RSSI',`<span id="drs">${Math.round(d.rssi)} dBm</span>`],
   ['Est. range',fmtRange(estRange(d))],['First seen',ago(now-d.first)+' ago'],[S.mode==='live'?'Last seen':(d.proto==='BLE'?'Adverts':'Frames'),S.mode==='live'?ago(now-d.last)+' ago':d.frames.toLocaleString('en-US')],
  ];
  if(S.mode==='live'&&d.proto==='BLE'&&d.uuids&&d.uuids.length)cells[2][1]+=` · svc ${d.uuids.slice(0,3).join(', ')}`;
  $('#dos').innerHTML=`<div class="dos-top"><h3>${esc(dispName(d))}</h3><span class="c-dim">${d.proto==='BLE'?'Bluetooth LE':'Wi-Fi'} · ${esc(d.kind.toLowerCase())}</span>${d.flag?`<span class="ftag ${sevCls(s)}">${titleCase(d.flag)}</span>`:''}</div>
  <div class="kv">${cells.map(([k,v])=>`<div><span class="lbl">${k}</span><b>${k==='RSSI'?v:esc(v)}</b></div>`).join('')}</div>
  <canvas id="dhist" aria-label="Signal strength history"></canvas>
  <div class="note ${s==='crit'?'crit':s==='warn'?'warn':''}">${esc(noteFor(d))}</div>`;
  drawHist(d);
}
function drawHist(d){const c=$('#dhist');if(!c)return;const {ctx,w,h}=fit(c);ctx.clearRect(0,0,w,h);const col=sev(d)==='crit'?COL.crit:sev(d)==='warn'?COL.warn:d.proto==='BLE'?COL.ble:COL.fg;
  const lo=-100,hi=-35,Y=v=>h-3-(v-lo)/(hi-lo)*(h-6),X=i=>i/Math.max(1,d.hist.length-1)*(w-40)+40;
  ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textBaseline='middle';ctx.textAlign='left';
  for(const v of [-50,-90]){ctx.fillText(v,0,Y(v));ctx.strokeStyle=alpha(COL.fg,.07);ctx.beginPath();ctx.moveTo(40,Y(v));ctx.lineTo(w,Y(v));ctx.stroke()}
  if(d.hist.length<2)return;
  ctx.beginPath();d.hist.forEach((v,i)=>i?ctx.lineTo(X(i),Y(v)):ctx.moveTo(X(i),Y(v)));ctx.strokeStyle=col;ctx.stroke()}

/* ---------- frame inspector ---------- */
function tlvClasses(bytes,ble){
  const cls=new Array(bytes.length).fill('');let i=0;
  while(i+1<bytes.length){
    if(ble){const len=bytes[i];if(!len)break;const type=bytes[i+1];cls[i]=cls[i+1]='hx-fc';const c=type===0x09||type===0x08?'hx-ss':type===0xFF?'hx-rsn':type===0x16?'hx-ad':'';for(let k=i+2;k<i+1+len&&k<bytes.length;k++)cls[k]=c;i+=1+len}
    else{const eid=bytes[i],len=bytes[i+1];cls[i]=cls[i+1]='hx-fc';const c=eid===0?'hx-ss':eid===48?'hx-rsn':eid===221?'hx-ad':'';for(let k=i+2;k<i+2+len&&k<bytes.length;k++)cls[k]=c;i+=2+len}
  }
  return cls;
}
function paintHex(bytes,clsAt){
  const n=bytes.length;let out='';
  for(let o=0;o<n;o+=8){let hx='',as='';for(let j=0;j<8;j++){const i=o+j;if(i<n){const b=bytes[i],c=clsAt(i);hx+=(c?`<span class="${c}">${h2(b)}</span>`:h2(b))+' ';as+=b>=32&&b<127?esc(String.fromCharCode(b)):'.'}else hx+='   '}
    out+=`<span class="hx-o">${o.toString(16).padStart(4,'0')}</span>  ${hx} <span class="hx-as">${as}</span>\n`}
  $('#hex').innerHTML=out||'<span class="c-dim">No bytes.</span>';
}
let frameBusy=false;
async function renderFrame(){
  if(S.mode==='sim'){if(!SIM)return;const f=simFrame();$('#hxn').textContent=f.num;$('#hxh').innerHTML=f.info;paintHex(f.bytes,f.cls);return}
  if(frameBusy)return;
  let d=S.byId.get(S.sel);if(!d||!S.view.includes(d))d=S.view.length?pick(S.view):null;
  if(!d){$('#hxh').innerHTML='Waiting for contacts…';$('#hex').innerHTML='';$('#hxn').textContent='—';return}
  frameBusy=true;const ep=S.epoch;const hex=await liveRaw(d);frameBusy=false;
  if(ep!==S.epoch)return;
  const bytes=hex?hex.match(/../g).map(x=>parseInt(x,16)):[];
  const ble=d.proto==='BLE';
  $('#hxn').textContent=`${d.frames} ${ble?'adverts':'scans'}`;
  $('#hxh').innerHTML=(ble
    ?`<b>BLE advertisement</b> from ${esc(d.mac)}, rebuilt from the parsed fields<br>${esc(d.vendor||'Unknown vendor')}${d.tracker?`, <span class="c-crit">${esc(d.tracker)}</span>`:''}${d.name?`, "${esc(d.name)}"`:''}`
    :`<b>Beacon information elements</b> from ${esc(d.mac)}<br>SSID "${esc(dispName(d))}", ch ${d.ch}, ${esc(d.sec)}${d.std?', 802.11'+esc(d.std):''}`)
    +`<br><span class="mono">${bytes.length} bytes · ${bytes.length?'tag/length in amber':'not available from this backend'}</span>`;
  const cls=tlvClasses(bytes,ble);paintHex(bytes,i=>cls[i]);
}

/* ---------- analyst shell ---------- */
const shEl=$('#sh');
const shellQueue=[];
async function typeJob(job,ep){
  const div=document.createElement('div');div.className='ln';div.innerHTML='<span class="ps">analyst@spectra ~ $</span> <span class="cmd"></span><span class="cur"></span>';shEl.appendChild(div);shEl.scrollTop=shEl.scrollHeight;
  const cmd=div.querySelector('.cmd');const plain=job.cmd.replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
  for(const ch of plain){if(ep!==S.epoch)return;await wait(REDUCE?2:rnd(25,70));while(S.paused)await wait(200);cmd.textContent+=ch}
  const cur=div.querySelector('.cur');if(cur)cur.remove();
  for(const o of job.out){if(ep!==S.epoch)return;await wait(REDUCE?2:50);line(shEl,`<div class="o">${o}</div>`,120)}
}
async function shellLoop(){
  let si=0;
  for(;;){
    const ep=S.epoch;let job=shellQueue.shift();
    if(!job){if(S.mode==='sim'&&!S.paused&&SIM){job=SIM_SCRIPTS[si++%SIM_SCRIPTS.length]()}else{await wait(400);continue}}
    await typeJob(job,ep);
    await wait(S.mode==='sim'?rnd(1500,2500):250);
  }
}

/* ---------- exposure ---------- */
let expo=0;
function levelOf(v){return v>=80?['High',COL.crit]:v>=62?['Elevated',COL.warn]:v>=40?['Guarded',COL.warn]:v>=20?['Low',COL.mid]:['Minimal',COL.ok]}
function drawGauge(){
  const c=$('#gauge');const {ctx,w,h}=fit(c);ctx.clearRect(0,0,w,h);
  const cx=w/2,cy=h*.62,R=Math.min(w/2,h*.62)-6;const a0=Math.PI*.8,a1=Math.PI*2.2;const [lbl,col]=levelOf(expo);
  ctx.lineWidth=4;ctx.strokeStyle=COL.line2;ctx.beginPath();ctx.arc(cx,cy,R,a0,a1);ctx.stroke();
  ctx.strokeStyle=col;ctx.beginPath();ctx.arc(cx,cy,R,a0,a0+(a1-a0)*expo/100);ctx.stroke();ctx.lineWidth=1;
  for(let v=0;v<=100;v+=25){const t=a0+(a1-a0)*v/100;ctx.strokeStyle=COL.dim;ctx.beginPath();ctx.moveTo(cx+Math.cos(t)*(R-7),cy+Math.sin(t)*(R-7));ctx.lineTo(cx+Math.cos(t)*(R-11),cy+Math.sin(t)*(R-11));ctx.stroke()}
  ctx.fillStyle=COL.fg;ctx.font=`500 30px ${MONO}`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(expo,cx,cy-6);
  ctx.font=`11px ${SANS}`;ctx.fillStyle=col;ctx.fillText(lbl,cx,cy+18);
}
function actionList(){
  const g={};for(const d of S.view)if(d.flag)(g[d.flag]=g[d.flag]||[]).push(d);
  const n=f=>(g[f]||[]).length,pl=(k,w)=>k===1?w:w+'s',A=[];
  if(n('EVIL TWIN'))A.push(['crit',`Possible evil twin: "${esc(g['EVIL TWIN'][0].name)}" is broadcast both open and secured.`,'Check for the padlock before joining.']);
  if(n('FOLLOWING'))A.push(['crit',`${n('FOLLOWING')} ${pl(n('FOLLOWING'),'tracker')} in range for over ${SET.trackerMin} min.`,'Check bags and run a tracker scan on your phone.']);
  if(S.mode==='sim'&&SIM&&SIM.deauth>3)A.push(['warn',`${Math.round(SIM.deauth)} deauth frames in the last minute on ch 6.`,'Expect forced reconnects.']);
  if(n('OPEN'))A.push(['warn',`${n('OPEN')} open ${pl(n('OPEN'),'network')} in range.`,'Use a VPN and skip logins.']);
  if(n('WEP')+n('LEGACY WPA'))A.push(['warn',`${n('WEP')+n('LEGACY WPA')} ${pl(n('WEP')+n('LEGACY WPA'),'network')} with outdated security.`,'Avoid them, or upgrade them if they are yours.']);
  if(n('ADV FLOOD'))A.push(['warn','A BLE spam source is sending fake pairing pop-ups.','Decline pairing you didn\'t start.']);
  if(n('NO PAIRING AUTH'))A.push(['warn','A smart lock accepts unauthenticated pairing.','Update its firmware.']);
  if(n('TRACKER'))A.push(['info',`${n('TRACKER')} ${pl(n('TRACKER'),'tracker')} seen briefly.`,'Usually someone passing by.']);
  if(n('HIDDEN'))A.push(['info',`${n('HIDDEN')} hidden ${pl(n('HIDDEN'),'network')}.`,'Hiding a network name doesn\'t make it private.']);
  if(n('PROBE LEAK'))A.push(['info',`${n('PROBE LEAK')} ${pl(n('PROBE LEAK'),'phone')} leaking saved network names.`,'Forget old networks.']);
  if(!A.length)A.push(['info','Nothing risky in range right now.','Watch for new networks with familiar names.']);
  return A.slice(0,6);
}
function renderExpo(){
  expo=computeExpo();const [lbl,col]=levelOf(expo);
  $('#expChip').textContent=`${expo} / 100`;$('#lvl').textContent=lbl;$('#lvlDot').style.background=col;
  $('#acts').innerHTML=actionList().map(([s,a,b])=>`<li class="${s}"><i></i><div>${a} <span>${b}</span></div></li>`).join('');
  drawGauge();
}

/* ---------- composition ---------- */
function renderMix(){
  const aps=S.wlan.filter(d=>d.kind==='AP'),bl=S.ble;
  const secOf=s=>/WPA3|WPA2\/3/.test(s)?'WPA3':/OWE/.test(s)?'Enhanced open':s==='OPEN'?'Open':s==='WEP'||s==='WPA'||/TKIP/.test(s)?'Legacy':'WPA2';
  const SC=[['WPA3',COL.ok],['WPA2',COL.mid],['Enhanced open',COL.ble],['Legacy',COL.warn],['Open',COL.crit]];
  const bands=[['2.4 GHz','2.4G'],['5 GHz','5G'],['6 GHz','6G']];
  const kinds={};for(const d of bl){const k=d.tracker?'tracker':d.kind.toLowerCase();kinds[k]=(kinds[k]||0)+1}
  const topK=Object.entries(kinds).sort((a,b)=>b[1]-a[1]).slice(0,6);
  const known=bl.filter(d=>d.local!=null),rand=known.filter(d=>d.local).length;
  const row=(k,n,tot,c,lab)=>`<div class="mrow"><span>${esc(k)}</span><span class="mtrack"><i style="width:${tot?(n/tot*100).toFixed(0):0}%;background:${c}"></i></span><span class="n">${lab??n}</span></div>`;
  $('#mix').innerHTML=`<div class="lbl">Wi-Fi security · ${aps.length} APs</div>`+SC.map(([k,c])=>row(k,aps.filter(a=>secOf(a.sec)===k).length,aps.length,c)).join('')
   +`<div class="lbl subh">Bands</div>`+bands.map(([k,b])=>row(k,aps.filter(a=>a.band===b).length,aps.length,COL.fg)).join('')
   +`<div class="lbl subh">Bluetooth types · ${bl.length} devices</div>`+(topK.length?topK.map(([k,n])=>row(k,n,bl.length,k==='tracker'?COL.crit:COL.ble)).join(''):'<div class="c-dim">None in view</div>')
   +`<div class="lbl subh">Privacy</div>`+row('Random BLE addr',rand,known.length,COL.ok,known.length?Math.round(rand/known.length*100)+'%':'—');
}

/* ---------- header & footer ---------- */
const TIPS=['Forget saved Wi-Fi networks you no longer use. Phones call out their names in probe requests.','Before joining a familiar network name, check it shows a padlock and the security type you expect.','Turn off Bluetooth discoverability when you are not pairing something.','An unknown tracker moving with you is worth checking. Run the tracker scan in your phone settings.','On open Wi-Fi, use a VPN and avoid typing passwords.','Retire WEP devices and keep router and IoT firmware up to date.','Turn on WPA3 and protected management frames where your router supports them.','Decline Bluetooth pairing requests you did not start.'];
let tipI=0;
function tickHeader(){$('#clk').textContent=new Date().toISOString().slice(11,19);const s=Math.floor((Date.now()-S.started)/1000);$('#ses').textContent=[Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,'0')).join(':')}
function tickCounts(){
  $('#hdrC').textContent=S.view.length;$('#hdrM').textContent=S.devs.length;
  const aps=S.wlan.filter(d=>d.kind==='AP');
  $('#w-ap').textContent=aps.length;$('#w-sta').textContent=S.mode==='live'?'n/a':S.wlan.filter(d=>d.kind==='STA').length;
  $('#w-sta').title=S.mode==='live'?'Seeing client devices needs monitor mode, which Windows adapters do not offer':'';
  $('#w-fl').textContent=S.wlan.filter(d=>sev(d)==='crit'||sev(d)==='warn').length;
  $('#w-st').textContent=S.wlan.length?`${Math.round(Math.max(...S.wlan.map(d=>d.rssi)))} dBm`:'—';
  $('#b-n').textContent=S.ble.length;$('#b-tr').textContent=S.ble.filter(b=>b.tracker).length;
  const known=S.ble.filter(b=>b.local!=null);$('#b-rnd').textContent=known.length?Math.round(known.filter(b=>b.local).length/known.length*100)+'%':'—';
  $('#b-adv').textContent=Math.round(S.mode==='live'?LIVE.advRate:SIM?SIM.adv:0);
  $('#nf').textContent=noiseFloor()+' dBm';
}
function nextTip(){const el=$('#tip');el.style.opacity=0;setTimeout(()=>{el.textContent=TIPS[tipI++%TIPS.length];el.style.opacity=1},REDUCE?0:400)}
$('#pause').onclick=()=>{S.paused=!S.paused;$('#pause').setAttribute('aria-pressed',S.paused);$('#pause').textContent=S.paused?'Resume':'Pause'};

/* ---------- loops ---------- */
let last=performance.now(),acc=0,fpsN=0,fpsT=0;
function frame(now){
  const dt=Math.min(.1,(now-last)/1000);last=now;
  if(!S.paused){
    T+=dt;
    if(!REDUCE){sweepW=(sweepW+dt*TAU/4)%TAU;sweepB=(sweepB+dt*TAU/3)%TAU;for(const d of S.devs)d.ang+=(d.drift||0)*dt}
    acc+=dt;const step=REDUCE?.25:ROW_DT;let k=0;while(acc>=step&&k<4){acc-=step;pushRow();k++}if(acc>step)acc=0;
  }
  drawRadar($('#rw'),S.wlan,sweepW,COL.fg,'4.0');
  drawRadar($('#rb'),S.ble,sweepB,COL.ble,'3.0');
  drawSpectrum();drawWF();
  fpsN++;fpsT+=dt;if(fpsT>1){$('#fps').textContent=`${Math.round(fpsN/fpsT)} fps · ${N} bins`;fpsN=0;fpsT=0}
  requestAnimationFrame(frame);
}
setInterval(tickHeader,250);
setInterval(()=>{if(S.paused)return;if(S.mode==='sim'&&SIM)simTick();analyze();tickCounts();renderTable();const d=S.byId.get(S.sel),e=$('#drs');if(e&&d){e.textContent=Math.round(d.rssi)+' dBm';drawHist(d)}},500);
setInterval(()=>{if(S.paused)return;tickUtil();drawChan();tickTel()},700);
setInterval(()=>{if(S.paused)return;renderMix();renderExpo();renderDossier()},2500);
setInterval(()=>{if(!S.paused)renderFrame()},S.mode==='live'?2500:1800);
setInterval(()=>{if(!S.paused)nextTip()},9000);
setInterval(()=>{if(S.mode==='live')pollLive()},1000);
setInterval(()=>{if(S.mode==='live')updateStatus()},1000);
(function evLoop(){if(S.mode==='sim'&&SIM&&!S.paused){simEvent();if(Math.random()<.3)simEvent()}setTimeout(evLoop,REDUCE?900:rnd(90,420))})();
addEventListener('resize',()=>{drawChan();drawGauge();TEL.forEach((t,i)=>spark($('#tc'+i),t.hist,t.col||COL.mid));const d=S.byId.get(S.sel);if(d)drawHist(d)});

/* ---------- shared with hw.js ---------- */
window.SPECTRA={COL,fit,alpha,esc,MONO,SANS,REDUCE,log,isPaused:()=>S.paused};

/* ---------- boot ---------- */
(async()=>{
  tickHeader();nextTip();
  const wanted=SET.mode;
  setMode('sim');
  requestAnimationFrame(frame);
  shellLoop();
  const ok=await probeLive();
  if(ok&&wanted!=='sim')setMode('live');else{SET.mode=wanted;saveSet();updateControls();updateStatus()}
})();
})();
