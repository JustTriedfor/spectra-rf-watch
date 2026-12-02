(()=>{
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
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const TAU=Math.PI*2;
function alpha(hex,a){const n=parseInt(hex.slice(1),16);return `rgba(${n>>16},${(n>>8)&255},${n&255},${a})`}
function macBytes(local){const b=Array.from({length:6},()=>ri(0,255));b[0]=local?((b[0]|2)&0xFE):(b[0]&0xFC);return b}
const macStr=b=>b.map(h2).join(':');
function fit(c){const r=c.getBoundingClientRect();const d=window.devicePixelRatio||1;const w=Math.max(1,Math.round(r.width*d)),h=Math.max(1,Math.round(r.height*d));if(c.width!==w||c.height!==h){c.width=w;c.height=h}const ctx=c.getContext('2d');ctx.setTransform(d,0,0,d,0,0);return{ctx,w:r.width,h:r.height}}

let paused=false,T=0,sel=null,deauthRecent=6,advRate=210;
const SESSION0=Date.now()-(14*60+22)*1000;

/* ---------- contacts ---------- */
const VENDORS=['Espressif','Realtek','MediaTek','Broadcom','Qualcomm','Intel','Murata','Nordic Semi','Silicon Labs','TI'];
const devs=[];let uid=0;const now0=Date.now();
function mk(o){const d=Object.assign({id:++uid,ang:rnd(0,TAU),drift:rnd(-.015,.015),phase:rnd(0,TAU),wob:rnd(.15,.8),act:rnd(.2,.6),frames:ri(40,9000),first:now0-ri(30,3600)*1000,hist:[]},o);d.rssi=d.base;d.local=!!(d.macB[0]&2);d.mac=macStr(d.macB);for(let i=0;i<90;i++)d.hist.push(d.base+Math.sin(i*.2*d.wob+d.phase)*3+rnd(-1.5,1.5));devs.push(d);return d}

const AP_SEED=[
 ['Office_Corp',6,'WPA2',-54,null,20],['Office_Corp',6,'OPEN',-47,'EVIL TWIN',20],['Lobby-Guest',1,'OPEN',-61,'OPEN',20],
 ['Studio_5G',44,'WPA3',-58,null,80],['HOME-7F2A',11,'WPA2',-71,null,20],['DIRECT-4410-Printer',6,'WPA2',-66,null,20],
 ['FreePublicWiFi',11,'OPEN',-74,'OPEN',20],['',1,'WPA2',-69,'HIDDEN',20],['IoT-Cam-03',3,'WEP',-77,'WEP',20],
 ['Kirana-5G',149,'WPA3',-64,null,40],['Meeting_Rm_B',36,'WPA2',-59,null,20],['Bus_WiFi',1,'WPA2',-83,null,20],
 ['Library-Public',157,'OPEN',-80,'OPEN',20],['Lab-Mesh',100,'WPA3',-67,null,80],['Lab-Mesh',11,'WPA3',-63,null,20],
 ['TV-Cast-9A1',36,'WPA2',-72,null,20],['Warehouse_AP2',6,'WPA2',-86,null,20],['NeighbourNet',1,'WPA2',-78,null,20],['Studio_2G',1,'WPA3',-60,null,20],
];
AP_SEED.forEach(([name,ch,sec,base,flag,bw])=>mk({proto:'WLAN',kind:'AP',name,ch,band:ch>14?'5G':'2.4G',sec,base,flag,bw,macB:macBytes(false),vendor:pick(VENDORS)}));
const aps=devs.filter(d=>d.kind==='AP');
const real=aps[0],twin=aps[1];twin.macB=real.macB.slice();twin.macB[5]=(twin.macB[5]+1)&255;twin.mac=macStr(twin.macB);twin.local=false;twin.first=now0-6*60*1000;twin.ang=real.ang+.35;

const PROBES=['HomeNet_2019','Hotel_Lux_Guest','AirportFree','Office_Corp','Gym-WiFi','CoffeeBar','Campus-Net','Grandma-WiFi','Clinic_Guest'];
for(let i=0;i<8;i++){const ch=pick([1,6,11,36,44]);const d=mk({proto:'WLAN',kind:'STA',name:'',ch,band:ch>14?'5G':'2.4G',sec:'—',base:ri(-86,-55),flag:i<2?'PROBE LEAK':null,probes:[pick(PROBES),pick(PROBES),pick(PROBES)],macB:macBytes(Math.random()<.7),vendor:pick(VENDORS),drift:rnd(-.06,.06)});d.name='client '+d.mac.slice(-5)}
const stas=devs.filter(d=>d.kind==='STA');

const BLE_SEED=[
 ['Unknown Tag','TRACKER',-58,'FOLLOWING'],['Band-6 Pro','WATCH',-49,null],['Buds-X','AUDIO',-55,null],['iBeacon 3F-02','BEACON',-70,null],
 ['iBeacon 3F-07','BEACON',-81,null],['Kitchen TV','TV',-76,null],['LE-Lock 22','LOCK',-68,'NO PAIRING AUTH'],['Thermo-HT','SENSOR',-79,null],
 ['','PHONE',-62,null],['','PHONE',-71,null],['','PHONE',-84,null],['ADV-Flood','SPAM',-60,'ADV FLOOD'],['Keyboard K3','HID',-66,null],
 ['Laptop-ENG07','LAPTOP',-73,null],['Scale-Pro','SENSOR',-88,null],['FitRing','WATCH',-64,null],['','UNKNOWN',-90,null],['Car-Kit 4','AUDIO',-85,null],
 ['Tag-7Q','TRACKER',-82,null],['Smart Bulb 2','SENSOR',-74,null],['','PHONE',-67,null],['Pulse-Ox','SENSOR',-77,null],
];
BLE_SEED.forEach(([name,kind,base,flag])=>mk({proto:'BLE',kind,name,ch:37,band:'BLE',sec:kind==='LOCK'?'Legacy':'LE SC',base,flag,macB:macBytes(['PHONE','WATCH','TRACKER','SPAM','AUDIO'].includes(kind)||Math.random()<.4),vendor:pick(VENDORS),drift:kind==='PHONE'?rnd(-.08,.08):kind==='TRACKER'?.025:rnd(-.01,.01)}));
const bles=devs.filter(d=>d.proto==='BLE');
const tracker=bles[0];tracker.first=now0-14*60*1000;

const SEV={'EVIL TWIN':'crit','FOLLOWING':'crit','ADV FLOOD':'warn','NO PAIRING AUTH':'warn','OPEN':'warn','WEP':'warn','HIDDEN':'info','PROBE LEAK':'info'};
const sev=d=>SEV[d.flag]||'ok';
const sevCls=s=>s==='crit'?'c-crit':s==='warn'?'c-warn':'c-mid';
function colorFor(d){const s=sev(d);if(s==='crit')return COL.crit;if(s==='warn')return COL.warn;return d.proto==='BLE'?COL.ble:COL.fg}
const frac=d=>clamp((-36-d.rssi)/56,.07,.97);
const meters=d=>Math.round(frac(d)*600)/10;
const dispName=d=>d.name||(d.proto==='WLAN'?'<hidden>':'<no name>');
const titleCase=s=>s?s.charAt(0)+s.slice(1).toLowerCase():s;
function tickRSSI(){for(const d of devs){d.rssi=d.base+Math.sin(T*d.wob+d.phase)*3+rnd(-1.6,1.6);d.hist.push(d.rssi);if(d.hist.length>90)d.hist.shift();d.frames+=ri(0,d.kind==='SPAM'?80:d.kind==='AP'?12:4)}}

/* ---------- radar ---------- */
let sweepW=0,sweepB=1.7;
function drawRadar(c,list,sweep,base,tag,period){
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
  for(let i=1;i<=4;i++)ctx.fillText(`${15*i} m`,cx+4,cy-R*i/4+8);
  const sa=sweep-Math.PI/2;
  if(!REDUCE&&ctx.createConicGradient){const trail=.9,s1=trail/TAU;const cg=ctx.createConicGradient(sa-trail,cx,cy);cg.addColorStop(0,alpha(base,0));cg.addColorStop(s1,alpha(base,.09));cg.addColorStop(Math.min(1,s1+.0005),alpha(base,0));cg.addColorStop(1,alpha(base,0));ctx.fillStyle=cg;ctx.beginPath();ctx.arc(cx,cy,R,0,TAU);ctx.fill();
    ctx.strokeStyle=alpha(base,.45);ctx.beginPath();ctx.moveTo(cx,cy);ctx.lineTo(cx+Math.cos(sa)*R,cy+Math.sin(sa)*R);ctx.stroke()}
  const labels=[];
  for(const d of list){
    const fr=frac(d),an=d.ang-Math.PI/2,x=cx+Math.cos(an)*R*fr,y=cy+Math.sin(an)*R*fr;d._x=x;d._y=y;
    const dd=((sweep-d.ang)%TAU+TAU)%TAU;
    const a=REDUCE?1:.3+.7*Math.exp(-dd*1.1);
    const col=colorFor(d),s=sev(d),sta=d.kind==='STA';
    ctx.globalAlpha=sta&&s==='ok'?a*.55:a;ctx.fillStyle=sta&&s==='ok'?COL.mid:col;
    ctx.beginPath();ctx.arc(x,y,sta?1.6:2.4,0,TAU);ctx.fill();
    if(s==='crit'){ctx.strokeStyle=col;ctx.beginPath();ctx.arc(x,y,5.5,0,TAU);ctx.stroke()}
    ctx.globalAlpha=1;
    if(s==='crit'||s==='warn'||d.id===sel)labels.push({d,x,y,col,s});
  }
  ctx.textBaseline='middle';
  for(const L of labels){const right=L.x<cx+R*.45,ox=right?9:-9;ctx.textAlign=right?'left':'right';
    ctx.font=`10px ${SANS}`;ctx.fillStyle=L.d.id===sel?COL.fg:alpha(COL.fg,.8);ctx.fillText(dispName(L.d).slice(0,16),L.x+ox,L.y-6);
    ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.fillText(`${Math.round(L.d.rssi)} dBm`,L.x+ox,L.y+6)}
  const sd=list.find(d=>d.id===sel);
  if(sd){const x=sd._x,y=sd._y;ctx.strokeStyle=COL.fg;ctx.strokeRect(x-7.5,y-7.5,15,15);ctx.setLineDash([2,4]);ctx.strokeStyle=alpha(COL.fg,.25);ctx.beginPath();ctx.moveTo(cx,cy);ctx.lineTo(x,y);ctx.stroke();ctx.setLineDash([])}
  ctx.fillStyle=COL.fg;ctx.fillRect(cx-1.5,cy-1.5,3,3);
  ctx.font=`9.5px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textBaseline='top';ctx.textAlign='left';ctx.fillText(`${list.length} contacts`,0,0);
  ctx.textAlign='right';ctx.fillText(`brg ${String(Math.round(((sweep%TAU)+TAU)%TAU*180/Math.PI)).padStart(3,'0')}°`,w,0);
  ctx.textBaseline='bottom';ctx.textAlign='left';ctx.fillText('range 60 m',0,h);ctx.textAlign='right';ctx.fillText(REDUCE?'sweep held':`sweep ${period}s`,w,h);
}
const wlanList=devs.filter(d=>d.proto==='WLAN');
function pickAt(c,list,e){const r=c.getBoundingClientRect();const x=e.clientX-r.left,y=e.clientY-r.top;let best=null,bd=16;for(const d of list){const dd=Math.hypot((d._x??-99)-x,(d._y??-99)-y);if(dd<bd){bd=dd;best=d}}if(best)select(best.id)}
$('#rw').addEventListener('click',e=>pickAt($('#rw'),wlanList,e));
$('#rb').addEventListener('click',e=>pickAt($('#rb'),bles,e));

/* ---------- spectrum & waterfall ---------- */
const N=512,ROWS=240,ROW_DT=.06;
const BANDS={'2g':[2400,2490],'5g':[5150,5850]};
let band='2g';
const wfc=document.createElement('canvas');wfc.width=N;wfc.height=ROWS;const wctx=wfc.getContext('2d');
const rowImg=wctx.createImageData(N,1);
const avg=new Float32Array(N).fill(-97),peak=new Float32Array(N).fill(-97);
const LUT=(()=>{const st=[[0,[0,0,0]],[.28,[12,14,18]],[.46,[38,46,58]],[.62,[96,112,128]],[.78,[205,207,204]],[.9,[226,162,60]],[1,[255,236,214]]];const o=new Uint8ClampedArray(256*3);for(let i=0;i<256;i++){const t=i/255;let k=0;while(k<st.length-2&&t>st[k+1][0])k++;const [t0,c0]=st[k],[t1,c1]=st[k+1];const u=(t-t0)/(t1-t0);for(let j=0;j<3;j++)o[i*3+j]=c0[j]+(c1[j]-c0[j])*u}return o})();
let mw=0;
function centre(d){if(d.band==='2.4G')return 2407+5*d.ch;return 5000+5*d.ch+(d.bw===40?10:d.bw===80?30:0)}
function specRow(){
  const [f0,f1]=BANDS[band],span=f1-f0,row=new Float32Array(N);
  for(let i=0;i<N;i++)row[i]=-97+Math.random()*5+(Math.random()<.006?8:0);
  const em=[];
  for(const d of aps){if((band==='2g')!==(d.band==='2.4G'))continue;d.act=clamp(d.act+rnd(-.06,.06),.05,.7);
    if(Math.random()<d.act*.55)em.push({fc:centre(d),bw:d.bw,lvl:d.rssi+2+rnd(-5,2)});
    else if(Math.random()<.07)em.push({fc:centre(d),bw:d.bw,lvl:d.rssi-6})}
  if(band==='2g'){
    for(const d of bles){if(Math.random()<(d.kind==='SPAM'?.6:.09))em.push({fc:pick([2402,2426,2480]),bw:2,lvl:d.rssi+6});
      if(['WATCH','AUDIO','HID'].includes(d.kind)&&Math.random()<.22){const k=ri(0,36);em.push({fc:2404+2*k+(k>=11?2:0),bw:2,lvl:d.rssi+4})}}
    if(mw>0){em.push({fc:2452+Math.sin(T*1.7)*9,bw:10,lvl:-46+rnd(-4,3)});mw-=ROW_DT}else if(Math.random()<.002)mw=rnd(2,4);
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
function resetWF(){wctx.fillStyle='#000';wctx.fillRect(0,0,N,ROWS);avg.fill(-97);peak.fill(-97);for(let i=0;i<ROWS;i++){T+=ROW_DT*.2;pushRow()}}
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
  $('#pk').textContent=`${pf.toFixed(1)} MHz  ${avg[pi].toFixed(0)} dBm`;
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
const util={};CH24.concat(CH5).forEach(c=>util[c]=rnd(5,30));
function tickUtil(){
  for(const c of CH24){let t=4;for(const a of aps)if(a.band==='2.4G'){const o=Math.max(0,1-Math.abs(a.ch-c)/4.2);t+=a.act*o*(a.rssi>-70?38:20)}util[c]+=(clamp(t+rnd(-6,6),2,98)-util[c])*.25}
  for(const c of CH5){let t=3;for(const a of aps)if(a.band==='5G'){const lo=a.ch,hi=a.ch+(a.bw/5)-4;if(c>=lo&&c<=hi)t+=a.act*45}util[c]+=(clamp(t+rnd(-5,5),1,98)-util[c])*.25}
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
const TEL=[
 {k:'Frames/s',u:'',v:1120,step:()=>clamp(TEL[0].v+rnd(-70,70),700,1600)},
 {k:'BLE adverts/s',u:'',v:210,step:()=>advRate},
 {k:'Deauth/min',u:'',v:6,col:COL.crit,step:()=>Math.round(deauthRecent)},
 {k:'Noise floor',u:'dBm',v:-95,step:()=>{const a=Array.from(avg).sort((x,y)=>x-y);let s=0;for(let i=0;i<50;i++)s+=a[i];return Math.round(s/50*10)/10}},
 {k:'Probe req/s',u:'',v:34,step:()=>clamp(TEL[4].v+rnd(-5,5),8,80)},
 {k:'Handshakes',u:'total',v:17,step:()=>TEL[5].v+(Math.random()<.08?1:0)},
];
TEL.forEach(t=>{t.hist=Array.from({length:60},()=>t.v+(t.k==='Handshakes'?0:rnd(-1,1)*Math.abs(t.v)*.06))});
$('#tel').innerHTML=TEL.map((t,i)=>`<div class="tile"><div class="lbl">${t.k}</div><div class="v" id="tv${i}">0</div><canvas id="tc${i}"></canvas></div>`).join('');
function tickTel(){TEL.forEach((t,i)=>{t.v=t.step();t.hist.push(t.v);t.hist.shift();const fmt=Math.abs(t.v)>=100||Number.isInteger(t.v)?Math.round(t.v):t.v.toFixed(1);$('#tv'+i).innerHTML=`${fmt}${t.u?`<small>${t.u}</small>`:''}`;spark($('#tc'+i),t.hist,t.col||COL.mid)})}
function spark(c,data,col){const {ctx,w,h}=fit(c);if(w<10)return;ctx.clearRect(0,0,w,h);let mn=Infinity,mx=-Infinity;for(const v of data){if(v<mn)mn=v;if(v>mx)mx=v}if(mx-mn<1e-6){mx+=1;mn-=1}const X=i=>i/(data.length-1)*(w-4),Y=v=>h-2-(v-mn)/(mx-mn)*(h-4);
  ctx.beginPath();data.forEach((v,i)=>i?ctx.lineTo(X(i),Y(v)):ctx.moveTo(X(i),Y(v)));ctx.strokeStyle=col;ctx.lineWidth=1;ctx.stroke();
  ctx.fillStyle=COL.fg;ctx.beginPath();ctx.arc(X(data.length-1),Y(data[data.length-1]),1.8,0,TAU);ctx.fill()}

/* ---------- event stream ---------- */
const logEl=$('#log');
const ts=()=>new Date().toISOString().slice(11,23);
const pad=n=>String(n).padStart(3,' ');
function line(el,html,max=140){const near=el.scrollHeight-el.scrollTop-el.clientHeight<40;const div=document.createElement('div');div.className='ln';div.innerHTML=html;el.appendChild(div);while(el.children.length>max)el.firstChild.remove();if(near)el.scrollTop=el.scrollHeight}
function log(tag,cls,msg){line(logEl,`<span class="t">${ts()}</span> <span class="tag2 ${cls}">${tag}</span> ${msg}`)}
function genEvent(){
  const r=Math.random();
  if(r<.24){const a=pick(aps);log('wlan','tg-w',`beacon  ch${pad(a.ch)} ${a.mac} ${esc(dispName(a))} ${a.sec} ${Math.round(a.rssi)}`)}
  else if(r<.36){const s=pick(stas);log('wlan','tg-w',`probe   ${s.mac} → "${esc(pick(s.probes))}"`);TEL[4].v+=2}
  else if(r<.42){const s=pick(stas),a=pick(aps);log('wlan','tg-w',`data    ${s.mac} ⇄ ${a.mac} ${ri(64,1500)}B`)}
  else if(r<.46){const a=pick(aps.filter(x=>x.sec==='WPA2'||x.sec==='WPA3'));log('wlan','tg-w',`eapol   M${ri(1,4)}/4 ${a.mac} "${esc(dispName(a))}"`)}
  else if(r<.68){const b=pick(bles);log('ble','tg-b',`adv_ind ${b.mac} ${b.name?'"'+esc(b.name)+'"':'(no name)'} ch${pick([37,38,39])} ${Math.round(b.rssi)}`)}
  else if(r<.74){const b=pick(bles);log('ble','tg-b',`${pick(['scan_rsp','conn_ind','adv_nonc'])} ${b.mac} ${b.kind.toLowerCase()}`)}
  else if(r<.78){for(let i=0;i<3;i++)log('ble','tg-a',`adv_ind ${macStr(macBytes(true))} "Pair me ${h2(ri(0,255))}" flood`);advRate+=ri(20,60)}
  else if(r<.81){const n=ri(8,40);deauthRecent+=n;log('ids','tg-r',`deauth  ${n} frames ${real.mac} → broadcast, reason 7`);if(Math.random()<.5)addAlert('crit','Deauth burst',`${n} deauth frames on ch 6 aimed at Office_Corp clients. Often used to force reconnects to a twin AP.`)}
  else if(r<.87){log('sys','tg-s',pick([`sdr0 sweep ${band==='2g'?'2400–2490':'5150–5850'} MHz, ${N} bins, ${rnd(11,16).toFixed(1)} ms`,`wlan0 hop → ch ${pick([1,6,11,36,44,149])}, dwell 120 ms`,`ble0 scan window 30 ms / interval 40 ms`,`no gps fix (indoor), fixed position`,`ring buffer ${ri(61,79)}%, pcap rotate in ${ri(2,9)} min`,`classifier: ${devs.length} tracks, ${ri(0,3)} merged`]))}
  else if(r<.92){log('ids','tg-r',`tracker ${tracker.mac} in range ${14+Math.floor(T/60)} min, Δpos 0 m`)}
  else if(r<.96){log('ids','tg-a',`open    "${esc(pick(aps.filter(a=>a.sec==='OPEN')).name)}" ${ri(1,6)} clients unencrypted`)}
  else log('ids','tg-r',`twin    "Office_Corp" WPA2 → OPEN ${twin.mac} ${Math.round(twin.rssi)}`);
}

/* ---------- alerts ---------- */
const alerts=[];
function addAlert(s,title,detail){const ex=alerts.find(a=>a.title===title);if(ex){ex.n++;ex.t=new Date();ex.detail=detail;alerts.splice(alerts.indexOf(ex),1);alerts.unshift(ex)}else alerts.unshift({s,title,detail,t:new Date(),n:1});if(alerts.length>10)alerts.pop();renderAlerts()}
const SVN={crit:'Critical',warn:'Warning',info:'Info'};
function renderAlerts(){$('#alerts').innerHTML=alerts.map(a=>`<div class="al ${a.s}"><div class="h"><b>${esc(a.title)}</b><span>${a.n>1?`×${a.n} · `:''}${a.t.toISOString().slice(11,19)}</span></div><div class="sv ${a.s==='crit'?'c-crit':a.s==='warn'?'c-warn':'c-dim'}">${SVN[a.s]}</div><p>${esc(a.detail)}</p></div>`).join('');$('#alN').textContent=alerts.length}

/* ---------- table ---------- */
let filt='ALL';
document.querySelectorAll('[data-f]').forEach(b=>b.onclick=()=>{filt=b.dataset.f;document.querySelectorAll('[data-f]').forEach(x=>x.setAttribute('aria-pressed',x===b));renderTable()});
function renderTable(){
  let L=devs.slice();if(filt==='WLAN')L=L.filter(d=>d.proto==='WLAN');if(filt==='BLE')L=L.filter(d=>d.proto==='BLE');if(filt==='FLAG')L=L.filter(d=>d.flag);
  const rank={crit:0,warn:1,info:2,ok:3};L.sort((a,b)=>rank[sev(a)]-rank[sev(b)]||b.rssi-a.rssi);
  $('#tb').innerHTML=L.map(d=>{const s=sev(d),p=clamp((d.rssi+95)/60,0,1);const bc=s==='crit'?'var(--crit)':s==='warn'?'var(--warn)':d.proto==='BLE'?'var(--ble)':'var(--mid)';
    return `<tr data-id="${d.id}" class="${s}${d.id===sel?' sel':''}"><td><span class="${d.proto==='BLE'?'c-ble':''}">${d.proto==='BLE'?'BLE':'Wi-Fi'}</span> <span class="c-dim">${d.kind.toLowerCase()}</span></td><td class="nm">${esc(dispName(d))}</td><td>${d.mac}</td><td>${d.proto==='BLE'?'adv':d.ch}</td><td class="${d.sec==='OPEN'||d.sec==='WEP'||d.sec==='Legacy'?'c-warn':''}">${d.sec}</td><td><span class="bar"><i style="width:${(p*100).toFixed(0)}%;background:${bc}"></i></span>${Math.round(d.rssi)}</td><td>${meters(d).toFixed(1)} m</td><td>${d.flag?`<span class="flag ${sevCls(s)}">${titleCase(d.flag)}</span>`:'<span class="c-dim">—</span>'}</td></tr>`}).join('');
}
$('#tb').addEventListener('click',e=>{const tr=e.target.closest('tr');if(tr)select(+tr.dataset.id)});

/* ---------- detail ---------- */
const NOTES={
 'EVIL TWIN':'Same name as a trusted network, but open and louder. A phone set to auto-join could hand its traffic to whoever runs this access point. Check the security type before connecting, and forget networks you no longer use.',
 'OPEN':'Traffic on an open network is not encrypted at the Wi-Fi layer. Use a VPN, stick to HTTPS, and don\'t log in to anything important here.',
 'WEP':'WEP can be cracked in minutes with free tools. Anything on this network should move to WPA2 or WPA3.',
 'HIDDEN':'Hidden networks are still visible to scanners, and every device that remembers one calls out its name wherever it goes.',
 'FOLLOWING':'This tracker has stayed near the sensor across many scans while other contacts changed. If it isn\'t yours, check bags, coats and the car, and run your phone\'s tracker scan.',
 'NO PAIRING AUTH':'This lock accepts connections without authenticated pairing. Update its firmware and check the maker\'s security notes.',
 'ADV FLOOD':'Hundreds of adverts per second with rotating names. That pattern matches BLE spam tools that trigger fake pairing pop-ups. Decline pairing requests you didn\'t start.',
 'PROBE LEAK':'This client is calling out the names of networks it has saved, which reveals places its owner has been. Forgetting old networks stops this.',
};
function noteFor(d){if(d.flag)return NOTES[d.flag];if(d.kind==='AP')return d.sec==='WPA3'?'Strong setup. WPA3 with protected management frames resists deauth attacks and offline password guessing.':'Standard WPA2. Fine with a long passphrase; a short one can be guessed offline from a captured handshake.';if(d.proto==='WLAN')return 'Client device. No saved-network leaks seen from it in this session.';return d.local?'Normal advertising with a rotating random address, which makes this device hard to track over time.':'Fixed public address. Anyone with a scanner can recognise this device again in other places.'}
function select(id){sel=id;renderTable();renderDossier()}
function renderDossier(){
  const d=devs.find(x=>x.id===sel);if(!d)return;const s=sev(d);
  const age=Math.round((Date.now()-d.first)/1000);const brg=String(Math.round(((d.ang%TAU)+TAU)%TAU*180/Math.PI)).padStart(3,'0');
  $('#dos').innerHTML=`<div class="dos-top"><h3>${esc(dispName(d))}</h3><span class="c-dim">${d.proto==='BLE'?'Bluetooth LE':'Wi-Fi'} · ${d.kind.toLowerCase()}</span>${d.flag?`<span class="ftag ${sevCls(s)}">${titleCase(d.flag)}</span>`:''}</div>
  <div class="kv"><div><span class="lbl">Address</span><b>${d.mac}</b></div><div><span class="lbl">Address type</span><b>${d.local?'Random':'Public'}</b></div><div><span class="lbl">Vendor</span><b>${d.local?'Unknown':d.vendor}</b></div>
  <div><span class="lbl">${d.proto==='BLE'?'Channels':'Channel'}</span><b>${d.proto==='BLE'?'37 / 38 / 39':d.ch+' · '+d.band}</b></div><div><span class="lbl">Security</span><b>${d.sec}</b></div><div><span class="lbl">RSSI</span><b id="drs">${Math.round(d.rssi)} dBm</b></div>
  <div><span class="lbl">Bearing · range</span><b>${brg}° · ${meters(d).toFixed(1)} m</b></div><div><span class="lbl">First seen</span><b>${Math.floor(age/60)}m ${String(age%60).padStart(2,'0')}s ago</b></div><div><span class="lbl">Frames</span><b>${d.frames.toLocaleString('en-US')}</b></div></div>
  <canvas id="dhist" aria-label="Signal strength history"></canvas>
  <div class="note ${s==='crit'?'crit':s==='warn'?'warn':''}">${esc(noteFor(d))}</div>`;
  drawHist(d);
}
function drawHist(d){const c=$('#dhist');if(!c)return;const {ctx,w,h}=fit(c);ctx.clearRect(0,0,w,h);const col=colorFor(d);
  const lo=-100,hi=-35,Y=v=>h-3-(v-lo)/(hi-lo)*(h-6),X=i=>i/(d.hist.length-1)*(w-40)+40;
  ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textBaseline='middle';ctx.textAlign='left';
  for(const v of [-50,-90]){ctx.fillText(v,0,Y(v));ctx.strokeStyle=alpha(COL.fg,.07);ctx.beginPath();ctx.moveTo(40,Y(v));ctx.lineTo(w,Y(v));ctx.stroke()}
  ctx.beginPath();d.hist.forEach((v,i)=>i?ctx.lineTo(X(i),Y(v)):ctx.moveTo(X(i),Y(v)));ctx.strokeStyle=col;ctx.stroke()}

/* ---------- frame inspector ---------- */
let frameNo=48211;
function buildFrame(){
  const r=Math.random(),B=[255,255,255,255,255,255];let fc,a1,a2,a3,body=[],info,ss=null,rsn=null;
  if(r<.55){const a=pick(aps);fc=[0x80,0x00];a1=B;a2=a.macB;a3=a.macB;
    body=Array.from({length:8},()=>ri(0,255)).concat([0x64,0x00,a.sec==='OPEN'?0x01:0x11,0x04]);
    const s=[...a.name].map(c=>c.charCodeAt(0));const st=24+body.length+2;body.push(0x00,s.length,...s);ss=[st,st+s.length];
    body.push(0x01,0x08,0x82,0x84,0x8b,0x96,0x0c,0x12,0x18,0x24,0x03,0x01,a.ch);
    if(a.sec==='WPA2'||a.sec==='WPA3'){const rs=24+body.length;body.push(0x30,0x14,0x01,0x00,0x00,0x0f,0xac,0x04,0x01,0x00,0x00,0x0f,0xac,0x04,0x01,0x00,0x00,0x0f,0xac,a.sec==='WPA3'?0x08:0x02,a.sec==='WPA3'?0xcc:0x0c,0x00);rsn=[rs,rs+22]}
    info=`<b>802.11 beacon</b> from ${a.mac}<br>SSID "${esc(dispName(a))}", ch ${a.ch}, ${a.sec==='OPEN'?'<span class="c-warn">no RSN (open)</span>':a.sec==='WEP'?'<span class="c-warn">WEP privacy bit</span>':'RSN '+(a.sec==='WPA3'?'SAE, PMF required':'PSK, CCMP')}`}
  else if(r<.85){const s=pick(stas),p=pick(s.probes);fc=[0x40,0x00];a1=B;a2=s.macB;a3=B;
    const sb=[...p].map(c=>c.charCodeAt(0));ss=[26,26+sb.length];body=[0x00,sb.length,...sb,0x01,0x04,0x02,0x04,0x0b,0x16];
    info=`<b>802.11 probe request</b> from ${s.mac}${s.local?' (random)':''}<br>Asks for "<span class="c-warn">${esc(p)}</span>", a saved network name`}
  else{fc=[0xC0,0x00];a1=B;a2=real.macB;a3=real.macB;body=[0x07,0x00];
    info=`<b class="c-crit">802.11 deauthentication</b>, spoofed source ${real.mac}<br>Broadcast destination, reason 7`}
  const seq=ri(0,4095)<<4;return {bytes:[...fc,0,0,...a1,...a2,...a3,seq&255,seq>>8,...body,ri(0,255),ri(0,255),ri(0,255),ri(0,255)],info,ss,rsn};
}
function renderFrame(){
  const f=buildFrame();frameNo+=ri(3,90);$('#hxn').textContent='#'+frameNo;
  $('#hxh').innerHTML=f.info+`<br><span class="mono">${f.bytes.length} bytes · ${ts()}</span>`;
  const n=f.bytes.length;const cls=i=>i<2?'hx-fc':i>=4&&i<22?'hx-ad':f.ss&&i>=f.ss[0]&&i<f.ss[1]?'hx-ss':f.rsn&&i>=f.rsn[0]&&i<f.rsn[1]?'hx-rsn':i>=n-4?'hx-fcs':'';
  let out='';for(let o=0;o<n;o+=8){let hx='',as='';for(let j=0;j<8;j++){const i=o+j;if(i<n){const b=f.bytes[i],c=cls(i);hx+=(c?`<span class="${c}">${h2(b)}</span>`:h2(b))+' ';as+=b>=32&&b<127?esc(String.fromCharCode(b)):'.'}else hx+='   '}
    out+=`<span class="hx-o">${o.toString(16).padStart(4,'0')}</span>  ${hx} <span class="hx-as">${as}</span>\n`}
  $('#hex').innerHTML=out;
}

/* ---------- analyst shell ---------- */
const shEl=$('#sh');
const TIPS=['Forget saved Wi-Fi networks you no longer use. Phones call out their names in probe requests.','Before joining a familiar network name, check it shows a padlock and the security type you expect.','Turn off Bluetooth discoverability when you are not pairing something.','An unknown tracker moving with you is worth checking. Run the tracker scan in your phone settings.','On open Wi-Fi, use a VPN and avoid typing passwords.','Retire WEP devices and keep router and IoT firmware up to date.','Turn on WPA3 and protected management frames where your router supports them.','Decline Bluetooth pairing requests you did not start.'];
const SCRIPTS=[
 ()=>({cmd:'rfwatch status',out:[`sensors   <b>wlan0</b> monitor, <b>ble0</b> scan, <b>sdr0</b> ${band==='2g'?'2.4':'5'} GHz`,`uptime    <b>${$('#ses').textContent}</b>`,`contacts  wi-fi <b>${wlanList.length}</b>, ble <b>${bles.length}</b>`,`flags     <span class="c-crit">${devs.filter(d=>sev(d)==='crit').length} critical</span>, <span class="c-warn">${devs.filter(d=>sev(d)==='warn').length} warning</span>`]}),
 ()=>({cmd:'wlan ssid --dupes',out:[`Office_Corp  ${real.mac}  WPA2  ${Math.round(real.rssi)}`,`Office_Corp  ${twin.mac}  <span class="c-crit">OPEN</span>  ${Math.round(twin.rssi)}`,`security downgrade on same SSID: <span class="c-crit">likely evil twin</span>`]}),
 ()=>({cmd:'ble trackers --since 30m',out:[`${tracker.mac}  "Unknown Tag"  ${14+Math.floor(T/60)} min  Δpos 0 m  <span class="c-crit">following</span>`,`${bles.find(b=>b.name==='Tag-7Q').mac}  "Tag-7Q"  3 min  Δpos 22 m  passing`]}),
 ()=>({cmd:'wlan probes --top 4',out:stas.slice(0,4).map(s=>`${s.mac}  ${s.probes.map(p=>'"'+esc(p)+'"').join(', ')}`)}),
 ()=>({cmd:'ids tail -n 3',out:alerts.slice(0,3).map(a=>`<span class="${a.s==='crit'?'c-crit':'c-warn'}">${a.s}</span>  ${esc(a.title)}`)}),
 ()=>({cmd:'spectrum peak --band '+(band==='2g'?'2.4':'5'),out:[`peak   <b>${$('#pk').textContent}</b>`,`floor  <b>${$('#nf').textContent}</b>`,`busy   ch ${CH24.reduce((a,c)=>util[c]>util[a]?c:a,1)} at <b>${Math.round(Math.max(...CH24.map(c=>util[c])))}%</b>`]}),
];
async function shellLoop(){
  let si=0;
  while(true){
    const s=SCRIPTS[si++%SCRIPTS.length]();
    const div=document.createElement('div');div.className='ln';div.innerHTML='<span class="ps">analyst@k7 ~ $</span> <span class="cmd"></span><span class="cur"></span>';shEl.appendChild(div);shEl.scrollTop=shEl.scrollHeight;
    const cmd=div.querySelector('.cmd');
    for(const ch of s.cmd){await wait(REDUCE?5:rnd(40,100));while(paused)await wait(200);cmd.textContent+=ch}
    div.querySelector('.cur').remove();
    for(const o of s.out){await wait(REDUCE?5:60);line(shEl,`<div class="o">${o}</div>`,120)}
    await wait(REDUCE?3000:rnd(1500,2500));while(paused)await wait(200);
  }
}

/* ---------- exposure ---------- */
let expo=0;
function computeExpo(){let s=8;for(const d of devs){const v=sev(d);s+=v==='crit'?14:v==='warn'?5:v==='info'?1:0}s+=Math.min(14,deauthRecent*.4);return clamp(Math.round(s),0,100)}
function levelOf(v){return v>=80?['High',COL.crit]:v>=62?['Elevated',COL.warn]:v>=40?['Guarded',COL.warn]:v>=20?['Low',COL.mid]:['Minimal',COL.ok]}
function drawGauge(){
  const c=$('#gauge');const {ctx,w,h}=fit(c);ctx.clearRect(0,0,w,h);
  const cx=w/2,cy=h*.62,R=Math.min(w/2,h*.62)-6;const a0=Math.PI*.8,a1=Math.PI*2.2;const [lbl,col]=levelOf(expo);
  ctx.lineCap='butt';ctx.lineWidth=4;ctx.strokeStyle=COL.line2;ctx.beginPath();ctx.arc(cx,cy,R,a0,a1);ctx.stroke();
  ctx.strokeStyle=col;ctx.beginPath();ctx.arc(cx,cy,R,a0,a0+(a1-a0)*expo/100);ctx.stroke();ctx.lineWidth=1;
  for(let v=0;v<=100;v+=25){const t=a0+(a1-a0)*v/100;ctx.strokeStyle=COL.dim;ctx.beginPath();ctx.moveTo(cx+Math.cos(t)*(R-7),cy+Math.sin(t)*(R-7));ctx.lineTo(cx+Math.cos(t)*(R-11),cy+Math.sin(t)*(R-11));ctx.stroke()}
  ctx.fillStyle=COL.fg;ctx.font=`500 30px ${MONO}`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(expo,cx,cy-6);
  ctx.font=`11px ${SANS}`;ctx.fillStyle=col;ctx.fillText(lbl,cx,cy+18);
}
function renderExpo(){
  expo=computeExpo();const [lbl,col]=levelOf(expo);
  $('#expChip').textContent=`${expo} / 100`;$('#lvl').textContent=lbl;$('#lvlDot').style.background=col;
  const opens=aps.filter(a=>a.flag==='OPEN').length;
  const A=[
   ['crit',`Evil twin of Office_Corp is open and ${Math.round(twin.rssi-real.rssi)} dB louder than the real one.`,'Check for the padlock before joining.'],
   ['crit',`Unknown tracker near you for ${14+Math.floor(T/60)} min.`,'Check bags and run a tracker scan.'],
   ['warn',`${Math.round(deauthRecent)} deauth frames in the last minute on ch 6.`,'Expect forced reconnects.'],
   ['warn',`${opens} open networks in range.`,'Use a VPN and skip logins.'],
   ['warn','A BLE spam source is sending fake pairing pop-ups.','Decline pairing you didn\'t start.'],
   ['info',`${stas.filter(s=>s.flag).length} phones are leaking saved network names.`,'Forget old networks.'],
  ];
  $('#acts').innerHTML=A.map(([s,a,b])=>`<li class="${s}"><i></i><div>${a} <span>${b}</span></div></li>`).join('');
  drawGauge();
}

/* ---------- mix ---------- */
const MIX=[['Beacon',COL.fg,38],['Probe',COL.warn,9],['Data',COL.mid,31],['Control / ACK',COL.dim,14],['Deauth',COL.crit,1],['BLE advert',COL.ble,22],['BLE data',alpha(COL.ble,.55),6]];
const SECMIX=[['WPA3',COL.ok],['WPA2',COL.mid],['WEP',COL.warn],['OPEN',COL.crit]];
function renderMix(){
  MIX.forEach(m=>{m[3]=clamp((m[3]??m[2])+rnd(-1.5,1.5)+(m[0]==='Deauth'?deauthRecent*.02:0)+(m[0]==='BLE advert'?(advRate-210)*.01:0),.5,60)});
  const tot=MIX.reduce((s,m)=>s+m[3],0),st=aps.length;
  const randPct=Math.round(devs.filter(d=>d.local).length/devs.length*100);
  $('#mix').innerHTML=MIX.map(([k,c,,v])=>`<div class="mrow"><span>${k}</span><span class="mtrack"><i style="width:${(v/tot*160).toFixed(1)}%;background:${c}"></i></span><span class="n">${(v/tot*100).toFixed(1)}%</span></div>`).join('')
   +`<div class="lbl subh">Access point security</div>`+SECMIX.map(([k,c])=>{const n=aps.filter(a=>a.sec===k).length;return `<div class="mrow"><span>${k==='OPEN'?'Open':k}</span><span class="mtrack"><i style="width:${(n/st*100).toFixed(0)}%;background:${c}"></i></span><span class="n">${n}</span></div>`}).join('')
   +`<div class="lbl subh">Privacy</div><div class="mrow"><span>Random MACs</span><span class="mtrack"><i style="width:${randPct}%;background:var(--ok)"></i></span><span class="n">${randPct}%</span></div>`;
}

/* ---------- header & footer ---------- */
let uniq=146,tipI=0;
function tickHeader(){$('#clk').textContent=new Date().toISOString().slice(11,19);const s=Math.floor((Date.now()-SESSION0)/1000);$('#ses').textContent=[Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,'0')).join(':')}
function tickCounts(){
  if(Math.random()<.3)uniq+=ri(0,2);$('#hdrC').textContent=devs.length;$('#hdrM').textContent=uniq;
  $('#w-ap').textContent=aps.length;$('#w-sta').textContent=stas.length;$('#w-fl').textContent=wlanList.filter(d=>sev(d)==='crit'||sev(d)==='warn').length;
  const st=wlanList.reduce((a,b)=>b.rssi>a.rssi?b:a);$('#w-st').textContent=`${Math.round(st.rssi)} dBm`;
  $('#b-n').textContent=bles.length;$('#b-tr').textContent=bles.filter(b=>b.kind==='TRACKER').length;$('#b-rnd').textContent=Math.round(bles.filter(b=>b.local).length/bles.length*100)+'%';$('#b-adv').textContent=Math.round(advRate);
  $('#nf').textContent=TEL[3].v+' dBm';
}
function nextTip(){const el=$('#tip');el.style.opacity=0;setTimeout(()=>{el.textContent=TIPS[tipI++%TIPS.length];el.style.opacity=1},REDUCE?0:400)}

$('#pause').onclick=()=>{paused=!paused;$('#pause').setAttribute('aria-pressed',paused);$('#pause').textContent=paused?'Resume':'Pause'};

/* ---------- seed ---------- */
[['info','Probe leaks','2 phones are calling out saved network names, revealing where their owners have been.'],
 ['warn','Insecure smart lock','LE-Lock 22 allows pairing without authentication.'],
 ['warn','BLE advert flood','ADV-Flood is sending 400+ adverts/s with rotating names. Expect fake pairing pop-ups.'],
 ['warn','WEP in use','IoT-Cam-03 still uses WEP, which can be broken in minutes.'],
 ['warn','Open networks','3 open SSIDs in range. Logins sent over them can be read by others nearby.'],
 ['crit','Tracker following','"Unknown Tag" has stayed in range for 14 min while other contacts changed.'],
 ['crit','Evil twin detected','"Office_Corp" is also broadcast as an open network from a cloned BSSID, 7 dB louder than the real AP.'],
].forEach(a=>addAlert(...a));
resetWF();
for(let i=0;i<10;i++)tickUtil();
for(let i=0;i<60;i++)genEvent();
renderTable();renderMix();renderFrame();tickHeader();tickCounts();tickTel();
select(twin.id);renderExpo();drawChan();nextTip();
shellLoop();

/* ---------- loops ---------- */
let last=performance.now(),acc=0,fpsN=0,fpsT=0;
function frame(now){
  const dt=Math.min(.1,(now-last)/1000);last=now;
  if(!paused){
    T+=dt;
    if(!REDUCE){sweepW=(sweepW+dt*TAU/4)%TAU;sweepB=(sweepB+dt*TAU/3)%TAU;for(const d of devs)d.ang+=d.drift*dt}
    acc+=dt;const step=REDUCE?.25:ROW_DT;let k=0;while(acc>=step&&k<4){acc-=step;pushRow();k++}if(acc>step)acc=0;
  }
  drawRadar($('#rw'),wlanList,sweepW,COL.fg,'wlan','4.0');
  drawRadar($('#rb'),bles,sweepB,COL.ble,'ble','3.0');
  drawSpectrum();drawWF();
  fpsN++;fpsT+=dt;if(fpsT>1){$('#fps').textContent=`${Math.round(fpsN/fpsT)} fps · ${N} bins`;fpsN=0;fpsT=0}
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
setInterval(tickHeader,250);
setInterval(()=>{if(paused)return;tickRSSI();tickCounts();renderTable();const d=devs.find(x=>x.id===sel),e=$('#drs');if(e&&d){e.textContent=Math.round(d.rssi)+' dBm';drawHist(d)}},500);
setInterval(()=>{if(paused)return;tickUtil();drawChan();tickTel();deauthRecent=Math.max(0,deauthRecent*.93);advRate=clamp(advRate*.9+rnd(190,240)*.1,120,600)},700);
setInterval(()=>{if(paused)return;renderMix();renderExpo();renderDossier()},2500);
setInterval(()=>{if(!paused)renderFrame()},1800);
setInterval(()=>{if(!paused)nextTip()},9000);
(function evLoop(){if(!paused){genEvent();if(Math.random()<.3)genEvent()}setTimeout(evLoop,REDUCE?900:rnd(90,420))})();
setInterval(()=>{if(paused)return;const r=Math.random();if(r<.25)addAlert('crit','Tracker following',`"Unknown Tag" still in range after ${14+Math.floor(T/60)} min. Position relative to the sensor is unchanged.`);else if(r<.45)addAlert('warn','BLE advert flood',`${Math.round(advRate*2)} adverts/s from rotating addresses. Decline unexpected pairing pop-ups.`);else if(r<.6)addAlert('crit','Evil twin detected',`Twin AP ${twin.mac} at ${Math.round(twin.rssi)} dBm vs real AP at ${Math.round(real.rssi)} dBm.`);else if(r<.75)addAlert('info','New client',`${macStr(macBytes(true))} joined ${pick(aps).name||'a hidden network'} with a random MAC.`)},9000);
addEventListener('resize',()=>{drawChan();drawGauge();TEL.forEach((t,i)=>spark($('#tc'+i),t.hist,t.col||COL.mid));const d=devs.find(x=>x.id===sel);if(d)drawHist(d)});
})();
