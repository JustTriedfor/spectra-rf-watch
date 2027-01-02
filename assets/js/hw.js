/* SPECTRA external devices
 * Polls api/hw for USB serial devices the sensor has found, and builds one
 * panel cluster per device. Each sensor the firmware reports gets the panel
 * preset for its type (PANELS below). Sensors the board preset says the
 * hardware has, but the firmware is not sending, are listed with a hint.
 * The cluster only shows while at least one device is connected.
 */
(()=>{
'use strict';
const SP=window.SPECTRA;if(!SP)return;
const {COL,fit,alpha,esc,MONO,SANS,REDUCE}=SP;
const $=s=>document.querySelector(s);
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const TAU=Math.PI*2;
const fmt=(v,d=1)=>v==null||Number.isNaN(v)?'—':(Math.abs(v)>=1000?Math.round(v).toLocaleString('en-US'):(+v).toFixed(d));
/* A panel or device that fails on odd data must not take the others with it. */
const safely=(p,fn)=>{try{fn()}catch(e){if(!p.failed){p.failed=true;console.error(p.h?`panel ${p.h.textContent}`:`device ${p.id}`,e)}}};
const hhmmss=t=>new Date(t*1000).toISOString().slice(11,19);

const HW={seq:0,presets:null,boards:{},devs:new Map(),busy:false,ok:false,skew:0};
const store=(k,d)=>{try{return JSON.parse(localStorage.getItem(k)||'null')??d}catch(e){return d}};
const save=(k,v)=>{try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}};
const BOARD_PICK=store('spectra.boards',{});
const SWEEP_MODE=store('spectra.sweepmode',{});

/* ---------- shared drawing ---------- */
const LUT=(()=>{const st=[[0,[0,0,0]],[.28,[12,14,18]],[.46,[38,46,58]],[.62,[96,112,128]],[.78,[205,207,204]],[.9,[226,162,60]],[1,[255,236,214]]];const o=new Uint8ClampedArray(256*3);for(let i=0;i<256;i++){const t=i/255;let k=0;while(k<st.length-2&&t>st[k+1][0])k++;const [t0,c0]=st[k],[t1,c1]=st[k+1];const u=(t-t0)/(t1-t0);for(let j=0;j<3;j++)o[i*3+j]=c0[j]+(c1[j]-c0[j])*u}return o})();
function chart(c,series,opt={}){
  const {ctx,w,h}=fit(c);if(w<20)return;ctx.clearRect(0,0,w,h);
  let mn=opt.min??Infinity,mx=opt.max??-Infinity;
  if(opt.min==null||opt.max==null)for(const s of series)for(const v of s.data){if(v==null)continue;if(opt.min==null&&v<mn)mn=v;if(opt.max==null&&v>mx)mx=v}
  if(!isFinite(mn)||!isFinite(mx)){mn=0;mx=1}if(mx-mn<1e-6){mx+=1;mn-=1}
  const pad=(mx-mn)*.08;if(opt.min==null)mn-=pad;if(opt.max==null)mx+=pad;
  const L=opt.bare?0:34,T=opt.bare?2:4,B=h-(opt.bare?2:4),R=w-2,X=(i,n)=>L+i/Math.max(1,n-1)*(R-L),Y=v=>B-(v-mn)/(mx-mn)*(B-T);
  ctx.font=`9px ${MONO}`;ctx.textAlign='right';ctx.textBaseline='middle';
  if(!opt.bare)for(const v of [mn+(mx-mn)*.1,(mn+mx)/2,mx-(mx-mn)*.1]){ctx.strokeStyle=alpha(COL.fg,.06);ctx.beginPath();ctx.moveTo(L,Y(v));ctx.lineTo(R,Y(v));ctx.stroke();ctx.fillStyle=COL.dim;ctx.fillText(fmt(v,Math.abs(mx-mn)<5?2:0),L-5,Y(v))}
  for(const s of series){const n=s.data.length;if(n<2)continue;ctx.beginPath();let on=false;
    for(let i=0;i<n;i++){const v=s.data[i];if(v==null){on=false;continue}const x=X(i,n),y=Y(v);if(on)ctx.lineTo(x,y);else{ctx.moveTo(x,y);on=true}}
    ctx.strokeStyle=s.color;ctx.lineWidth=1;ctx.stroke()}
  if(opt.dots)for(const s of series){const n=s.data.length;ctx.fillStyle=s.color;for(let i=0;i<n;i++){const v=s.data[i];if(v==null)continue;ctx.fillRect(X(i,n)-1.5,Y(v)-1.5,3,3)}}
}
const legend=items=>`<div class="legend">${items.map(([c,l])=>`<span><i style="background:${c}"></i>${esc(l)}</span>`).join('')}</div>`;
function ring(arr,v,max=240){arr.push(v);if(arr.length>max)arr.shift()}

/* ---------- panel presets ---------- */
const BAND_PLANS=[
 {n:'EU433',lo:433.05,hi:434.79},{n:'CN470',lo:470,hi:510},{n:'EU868',lo:863,hi:870},{n:'IN865',lo:865,hi:867},
 {n:'GSM-900 up',lo:880,hi:915,cell:1},{n:'US915',lo:902,hi:928},{n:'AU915',lo:915,hi:928},{n:'AS923',lo:920,hi:925},
 {n:'KR920',lo:920.9,hi:923.3},{n:'GSM-900 down',lo:925,hi:960,cell:1},{n:'ISM 2.4',lo:2400,hi:2483.5},
 {n:'Wi-Fi 1',lo:2401,hi:2423},{n:'Wi-Fi 6',lo:2426,hi:2448},{n:'Wi-Fi 11',lo:2451,hi:2473},
];
const SYS_COL={GPS:COL.fg,GLONASS:COL.ble,Galileo:COL.ok,BeiDou:COL.warn,QZSS:COL.mid,NavIC:COL.dim,Multi:COL.mid};

const PANELS={};

/* RF sweep: stitched spectrum, max hold and waterfall from segment sweeps */
PANELS.rf_sweep={span:6,title:s=>s.label||'RF sweep',
 build(p,dev){
  p.mode=SWEEP_MODE[dev.key]||'start';
  p.body.innerHTML=`<div class="sw-top"><span class="seg" role="group" aria-label="Frequency field"><button class="btn" type="button" data-m="start">Freq = start</button><button class="btn" type="button" data-m="centre">Freq = centre</button></span><span class="c-dim sw-note">Which edge of each segment the firmware's frequency field marks.</span></div>
   <canvas class="sw-spec"></canvas><div class="sw-wf"><canvas></canvas></div>
   <div class="readout"><span>Span <b class="r-span">—</b></span><span>Step <b class="r-step">—</b></span><span>Sweeps/s <b class="r-rate">—</b></span><span>Floor <b class="r-floor">—</b></span><span>Peak <b class="r-peak">—</b></span><span>Cursor <b class="r-cur">—</b></span></div>
   <div class="sw-act"></div>`;
  p.spec=p.body.querySelector('.sw-spec');p.wf=p.body.querySelector('.sw-wf canvas');
  p.segs=new Map();p.times=[];p.acts=[];p.lastAct=0;p.grid=null;
  p.off=document.createElement('canvas');p.off.width=1;p.off.height=180;
  const setM=m=>{p.mode=m;SWEEP_MODE[dev.key]=m;save('spectra.sweepmode',SWEEP_MODE);p.body.querySelectorAll('[data-m]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.m===m));
    for(const s of p.segs.values())s.start=m==='start'?s.f:s.f-(s.v.length-1)/2*s.step;p.grid=null};
  p.body.querySelectorAll('[data-m]').forEach(b=>b.onclick=()=>setM(b.dataset.m));setM(p.mode);
  const hov=e=>{const r=p.spec.getBoundingClientRect();const g=p.grid;if(!g)return;const f=g.lo+(e.clientX-r.left-34)/(r.width-36)*(g.hi-g.lo);p.hover=f>=g.lo&&f<=g.hi?f:null};
  for(const c of [p.spec,p.wf]){c.addEventListener('pointermove',hov);c.addEventListener('pointerleave',()=>{p.hover=null})}
 },
 event(p,ev){
  if(ev.kind!=='sweep')return;const {f,step,v}=ev.data;p.unit=ev.data.unit||'dBm';
  const start=p.mode==='start'?f:f-(v.length-1)/2*step;
  const prev=p.segs.get(f);p.segs.set(f,{f,start,step,v,t:ev.t});ring(p.times,ev.t,60);
  if(!prev||prev.v.length!==v.length||prev.step!==step)p.grid=null;
  const g=this.grid(p);if(!g)return;
  const i0=Math.round((start-g.lo)/g.step),fl=this.floor(g);
  for(let i=0;i<v.length;i++){const k=i0+i;if(k<0||k>=g.n||v[i]==null)continue;const a=g.avg[k];
    // a burst: a channel that is normally quiet (average near the floor) jumps well above it.
    // Always-on carriers such as a cell tower keep a high average and are not flagged.
    if(a>-199&&a<fl+6&&v[i]-fl>15&&ev.t-p.lastAct>2){p.lastAct=ev.t;const fq=g.lo+(k+.5)*g.step;p.acts.unshift({t:ev.t,f:fq,v:v[i],d:v[i]-fl});p.acts.length=Math.min(p.acts.length,5);
      if(ev.t-(p.lastLog||0)>10){p.lastLog=ev.t;SP.log('hw','tg-a',`burst   ${esc(ev.dev)} ${fq.toFixed(2)} MHz ${Math.round(v[i])} ${esc(p.unit)} (+${Math.round(v[i]-fl)} dB over floor)`)}}
    g.cur[k]=v[i];g.seen[k]=ev.t;g.avg[k]=a<-199?v[i]:a*.85+v[i]*.15;g.max[k]=Math.max(g.max[k],v[i])}
 },
 grid(p){
  if(p.grid)return p.grid;if(!p.segs.size)return null;
  let lo=Infinity,hi=-Infinity,step=Infinity;for(const s of p.segs.values()){lo=Math.min(lo,s.start);hi=Math.max(hi,s.start+s.step*s.v.length);step=Math.min(step,s.step)}
  const n=clamp(Math.round((hi-lo)/step),1,4096);
  p.grid={lo,hi,step,n,cur:new Float32Array(n).fill(-200),avg:new Float32Array(n).fill(-200),max:new Float32Array(n).fill(-200),seen:new Float64Array(n)};
  p.off.width=n;const c=p.off.getContext('2d');c.fillStyle='#000';c.fillRect(0,0,n,p.off.height);p.row=c.createImageData(n,1);
  for(const s of p.segs.values()){const i0=Math.round((s.start-lo)/step);s.v.forEach((x,i)=>{const k=i0+i;if(k>=0&&k<n&&x!=null){p.grid.cur[k]=p.grid.avg[k]=p.grid.max[k]=x;p.grid.seen[k]=s.t}})}
  return p.grid;
 },
 tick(p,now){ // push one waterfall row and let max hold decay
  const g=this.grid(p);if(!g)return;const c=p.off.getContext('2d');c.drawImage(p.off,0,1);
  const fl=this.floor(g),D=p.row.data;
  for(let k=0;k<g.n;k++){const stale=now-g.seen[k]>8||g.cur[k]<-199;const v=stale?fl-6:g.cur[k];const idx=clamp(((v-(fl-8))/40*255)|0,0,255);D[k*4]=LUT[idx*3];D[k*4+1]=LUT[idx*3+1];D[k*4+2]=LUT[idx*3+2];D[k*4+3]=255;if(g.max[k]>-199)g.max[k]-=.04}
  c.putImageData(p.row,0,0);
 },
 floor(g){const a=Array.from(g.cur).filter(v=>v>-199).sort((x,y)=>x-y);return a.length?a[Math.floor(a.length*.3)]:-100},
 draw(p,now){
  const g=this.grid(p);const {ctx,w,h}=fit(p.spec);if(w<20)return;ctx.clearRect(0,0,w,h);
  if(!g){ctx.fillStyle=COL.dim;ctx.font=`11px ${SANS}`;ctx.fillText('Waiting for sweep data…',8,20);return}
  const L=34,R=w-2,top=30,bot=h-14,lo=g.lo,hi=g.hi,fl=this.floor(g);
  let pk=-200,pki=0;for(let k=0;k<g.n;k++)if(g.cur[k]>pk&&now-g.seen[k]<8){pk=g.cur[k];pki=k}
  const vmax=Math.max(-40,Math.ceil((pk+6)/10)*10),vmin=Math.min(-110,Math.floor((fl-10)/10)*10);
  const X=f=>L+(f-lo)/(hi-lo)*(R-L),Y=v=>top+(vmax-clamp(v,vmin,vmax))/(vmax-vmin)*(bot-top),XB=k=>L+(k+.5)/g.n*(R-L);
  // band plans that overlap the view, stacked in lanes
  const lanes=[[],[],[]];ctx.font=`9px ${MONO}`;
  for(const b of BAND_PLANS){if(b.hi<=lo||b.lo>=hi)continue;const x0=Math.max(L,X(b.lo)),x1=Math.min(R,X(b.hi));const lane=lanes.findIndex(l=>l.every(([a,z])=>x1<a-2||x0>z+2));if(lane<0)continue;lanes[lane].push([x0,x1]);
    const y=2+lane*9;ctx.fillStyle=b.cell?alpha(COL.warn,.5):alpha(COL.ble,.55);ctx.fillRect(x0,y+6,x1-x0,1.5);ctx.fillStyle=b.cell?COL.warn:COL.ble;ctx.textAlign='left';ctx.textBaseline='top';ctx.fillText(b.n,x0+2,y-1)}
  ctx.textAlign='right';ctx.textBaseline='middle';
  const vs=vmax-vmin>50?Math.ceil((vmax-vmin)/200)*20:10; // few lines, whatever the board sends
  for(let i=0,v=vmax;i<20&&v>=vmin;i++,v-=vs){const y=Y(v);ctx.strokeStyle=alpha(COL.fg,.06);ctx.beginPath();ctx.moveTo(L,y);ctx.lineTo(R,y);ctx.stroke();ctx.fillStyle=COL.dim;ctx.fillText(v,L-5,y)}
  ctx.textAlign='center';ctx.textBaseline='bottom';const span=hi-lo,st=span>200?10**Math.ceil(Math.log10(span/20)):span>40?10:span>15?5:span>6?2:1;
  for(let i=0,f=Math.ceil(lo/st)*st;i<30&&f<=hi;i++,f+=st){ctx.fillStyle=COL.dim;ctx.fillText(f,X(f),h);ctx.strokeStyle=alpha(COL.fg,.05);ctx.beginPath();ctx.moveTo(X(f),top);ctx.lineTo(X(f),bot);ctx.stroke()}
  // avg fill, max hold, live trace
  ctx.beginPath();ctx.moveTo(XB(0),bot);for(let k=0;k<g.n;k++)ctx.lineTo(XB(k),Y(g.avg[k]>-199?g.avg[k]:vmin));ctx.lineTo(XB(g.n-1),bot);ctx.closePath();ctx.fillStyle=alpha(COL.fg,.06);ctx.fill();
  ctx.beginPath();for(let k=0;k<g.n;k++){const y=Y(g.max[k]>-199?g.max[k]:vmin);k?ctx.lineTo(XB(k),y):ctx.moveTo(XB(k),y)}ctx.strokeStyle=alpha(COL.warn,.5);ctx.stroke();
  ctx.beginPath();for(let k=0;k<g.n;k++){const y=Y(g.cur[k]>-199?g.cur[k]:vmin);k?ctx.lineTo(XB(k),y):ctx.moveTo(XB(k),y)}ctx.strokeStyle=alpha(COL.fg,.9);ctx.stroke();
  for(const s of p.segs.values()){const age=now-s.t;if(age<.6){ctx.fillStyle=alpha(COL.fg,.5*(1-age/.6));ctx.fillRect(X(s.start),bot+1,X(s.start+s.step*s.v.length)-X(s.start),2)}}
  if(p.hover!=null){const x=X(p.hover);ctx.strokeStyle=alpha(COL.fg,.4);ctx.beginPath();ctx.moveTo(x,top);ctx.lineTo(x,bot);ctx.stroke()}
  // waterfall
  const W=fit(p.wf);W.ctx.clearRect(0,0,W.w,W.h);W.ctx.imageSmoothingEnabled=false;W.ctx.drawImage(p.off,L,0,W.w-L-2,W.h);
  W.ctx.strokeStyle=COL.line;W.ctx.strokeRect(L+.5,.5,W.w-L-3,W.h-1);
  W.ctx.font=`9px ${MONO}`;W.ctx.fillStyle=COL.dim;W.ctx.textAlign='right';W.ctx.textBaseline='top';W.ctx.fillText('now',L-5,2);W.ctx.textBaseline='bottom';W.ctx.fillText(`-${Math.round(p.off.height*.3)}s`,L-5,W.h-2);
  if(p.hover!=null){const x=X(p.hover);W.ctx.strokeStyle=alpha(COL.fg,.45);W.ctx.setLineDash([3,3]);W.ctx.beginPath();W.ctx.moveTo(x,0);W.ctx.lineTo(x,W.h);W.ctx.stroke();W.ctx.setLineDash([])}
  // readouts
  const q=s=>p.body.querySelector(s);const rate=p.times.filter(t=>now-t<5).length/5;
  q('.r-span').textContent=`${lo.toFixed(1)}–${hi.toFixed(1)} MHz`;q('.r-step').textContent=`${(g.step*1000).toFixed(0)} kHz`;q('.r-rate').textContent=rate.toFixed(1);
  q('.r-floor').textContent=`${fl.toFixed(0)} ${p.unit||'dBm'}`;q('.r-peak').textContent=pk>-199?`${(lo+(pki+.5)*g.step).toFixed(2)} MHz ${pk.toFixed(0)} ${p.unit||'dBm'}`:'—';
  if(p.hover!=null){const k=clamp(Math.floor((p.hover-lo)/g.step),0,g.n-1);q('.r-cur').textContent=`${p.hover.toFixed(2)} MHz ${g.cur[k]>-199?g.cur[k].toFixed(0):'—'} ${p.unit||'dBm'}`}else q('.r-cur').textContent='—';
  q('.sw-act').innerHTML=p.acts.length?p.acts.map(a=>`<div><span class="c-dim">${hhmmss(a.t)}</span> burst <b>${a.f.toFixed(2)} MHz</b> ${a.v.toFixed(0)} ${esc(p.unit||'dBm')} <span class="c-warn">+${a.d.toFixed(0)} dB over floor</span></div>`).join(''):'<div class="c-dim">No bursts on quiet channels yet. Always-on carriers are ignored.</div>';
 }};

/* GNSS: sky plot, signal bars, fix and track */
PANELS.gps={span:3,title:s=>s.label||'GNSS',
 build(p){p.body.innerHTML=`<canvas class="gps-sky"></canvas><canvas class="gps-snr"></canvas><div class="kv kv2"></div><canvas class="gps-trk"></canvas>`;p.track=[]},
 event(p,ev){if(ev.kind==='fix'&&ev.data.lat!=null)ring(p.track,ev.data,600)},
 update(p,s){const v=s.values;const fixTxt=v.fix>=3?'3D':v.fix===2?'2D':'No fix';const used=(v.sats||[]).filter(x=>x.used).length;
  const cells=[['Fix',`<span class="${v.fix>=2?'c-ok':'c-warn'}">${fixTxt}</span>`],['Satellites',`${v.sats_used??used} / ${v.sats_view??0}`],['HDOP',fmt(v.hdop)],
   ['Latitude',v.lat!=null?v.lat.toFixed(6):'—'],['Longitude',v.lon!=null?v.lon.toFixed(6):'—'],['Altitude',v.alt!=null?fmt(v.alt)+' m':'—'],
   ['Speed',v.speed_kmh!=null?fmt(v.speed_kmh)+' km/h':'—'],['Course',v.course!=null?fmt(v.course,0)+'°':'—'],['UTC',v.utc?esc(String(v.utc).padStart(6,'0')).replace(/(\d\d)(\d\d)(\d\d)/,'$1:$2:$3'):'—']];
  p.body.querySelector('.kv').innerHTML=cells.map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('')},
 draw(p,now,s){const v=s.values,sats=v.sats||[];
  {const {ctx,w,h}=fit(p.body.querySelector('.gps-sky'));ctx.clearRect(0,0,w,h);const cx=w/2,cy=h/2,R=Math.min(w,h)/2-14;
   ctx.strokeStyle=alpha(COL.fg,.1);for(const e of [0,30,60]){ctx.beginPath();ctx.arc(cx,cy,R*(90-e)/90,0,TAU);ctx.stroke()}
   ctx.beginPath();ctx.moveTo(cx-R,cy);ctx.lineTo(cx+R,cy);ctx.moveTo(cx,cy-R);ctx.lineTo(cx,cy+R);ctx.stroke();
   ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textAlign='center';ctx.textBaseline='middle';[['N',0,-1],['E',1,0],['S',0,1],['W',-1,0]].forEach(([l,x,y])=>ctx.fillText(l,cx+x*(R+8),cy+y*(R+8)));
   for(const st of sats){if(st.el==null||st.az==null)continue;const r=R*(90-st.el)/90,a=st.az*Math.PI/180,x=cx+r*Math.sin(a),y=cy-r*Math.cos(a);const col=SYS_COL[st.sys]||COL.mid;const sz=st.snr?2+st.snr/12:2;
    ctx.globalAlpha=st.snr?1:.4;if(st.used){ctx.fillStyle=col;ctx.beginPath();ctx.arc(x,y,sz,0,TAU);ctx.fill()}else{ctx.strokeStyle=col;ctx.beginPath();ctx.arc(x,y,sz,0,TAU);ctx.stroke()}
    ctx.globalAlpha=1;ctx.fillStyle=COL.dim;ctx.textAlign='left';ctx.fillText(st.prn,x+sz+2,y)}
   if(!sats.length){ctx.fillStyle=COL.dim;ctx.textAlign='center';ctx.fillText('No satellites reported',cx,cy+R/2)}}
  {const {ctx,w,h}=fit(p.body.querySelector('.gps-snr'));ctx.clearRect(0,0,w,h);const L=sats.slice().sort((a,b)=>(b.snr||0)-(a.snr||0)).slice(0,24);const bw=w/Math.max(12,L.length);
   ctx.font=`8px ${MONO}`;ctx.textAlign='center';ctx.textBaseline='bottom';
   L.forEach((st,i)=>{const bh=(h-12)*clamp((st.snr||0)/50,0,1);ctx.fillStyle=st.used?(SYS_COL[st.sys]||COL.mid):alpha(SYS_COL[st.sys]||COL.mid,.35);ctx.fillRect(i*bw+1,h-10-bh,bw-2,bh);ctx.fillStyle=COL.dim;ctx.fillText(st.prn,i*bw+bw/2,h)})}
  {const c=p.body.querySelector('.gps-trk');const {ctx,w,h}=fit(c);ctx.clearRect(0,0,w,h);const T=p.track;ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textBaseline='top';
   if(T.length<2){ctx.fillText(T.length?'Track: 1 fix':'Track appears once there is a fix',0,0);return}
   const lat0=T[T.length-1].lat,lon0=T[T.length-1].lon,k=Math.cos(lat0*Math.PI/180);const pts=T.map(q=>[(q.lon-lon0)*k*111320,(q.lat-lat0)*110540]);
   const ext=Math.max(5,...pts.map(([x,y])=>Math.max(Math.abs(x),Math.abs(y))));const sc=(Math.min(w,h)/2-6)/ext;
   ctx.strokeStyle=alpha(COL.ok,.8);ctx.beginPath();pts.forEach(([x,y],i)=>{const X=w/2+x*sc,Y=h/2-y*sc;i?ctx.lineTo(X,Y):ctx.moveTo(X,Y)});ctx.stroke();
   ctx.fillStyle=COL.fg;ctx.fillRect(w/2-2,h/2-2,4,4);ctx.fillStyle=COL.dim;ctx.fillText(`Track ±${ext<1000?Math.round(ext)+' m':(ext/1000).toFixed(1)+' km'}`,0,0)}
 }};

/* LoRa packets */
PANELS.lora_rx={span:4,title:s=>s.label||'LoRa receiver',
 build(p){p.body.innerHTML=`<div class="tiles t4"><div><span class="lbl">Packets</span><b class="l-n">0</b></div><div><span class="lbl">Per minute</span><b class="l-r">0</b></div><div><span class="lbl">Last RSSI</span><b class="l-rs">—</b></div><div><span class="lbl">Last SNR</span><b class="l-sn">—</b></div></div>
  <canvas class="lr-ch"></canvas>${legend([[COL.fg,'RSSI dBm'],[COL.ok,'SNR dB ×4']])}<div class="pk"><table><thead><tr><th>Time</th><th>RSSI</th><th>SNR</th><th>Len</th><th>Data</th></tr></thead><tbody></tbody></table></div>`;p.pk=[];p.rssi=[];p.snr=[];p.times=[]},
 event(p,ev){if(ev.kind!=='packet')return;const d=ev.data;p.pk.unshift({t:ev.t,...d});p.pk.length=Math.min(p.pk.length,40);ring(p.rssi,d.rssi,120);ring(p.snr,d.snr!=null?d.snr*4:null,120);ring(p.times,ev.t,500);p.dirty=true},
 update(p,s,now){const v=s.values,q=x=>p.body.querySelector(x);q('.l-n').textContent=v.packets??0;q('.l-r').textContent=p.times.filter(t=>now-t<60).length;q('.l-rs').textContent=v.rssi!=null?fmt(v.rssi,0):'—';q('.l-sn').textContent=v.snr!=null?fmt(v.snr):'—';
  if(p.dirty){p.dirty=false;q('tbody').innerHTML=p.pk.map(k=>`<tr><td>${hhmmss(k.t)}</td><td>${fmt(k.rssi,0)}</td><td>${fmt(k.snr)}</td><td>${k.len??''}</td><td class="nm">${esc(k.data||'')}</td></tr>`).join('')||'<tr><td colspan="5" class="c-dim">No packets yet.</td></tr>'}},
 draw(p){chart(p.body.querySelector('.lr-ch'),[{data:p.rssi,color:COL.fg},{data:p.snr,color:COL.ok}],{dots:true})}};

/* IMU: attitude, accelerometer and gyro traces */
PANELS.imu={span:4,title:s=>s.label||'IMU',
 build(p){p.body.innerHTML=`<div class="imu-top"><canvas class="imu-att"></canvas><div class="kv kv2 imu-kv"></div></div><div class="lbl">Accelerometer</div><canvas class="imu-a"></canvas>${legend([[COL.crit,'x'],[COL.ok,'y'],[COL.ble,'z']])}<div class="lbl">Gyroscope</div><canvas class="imu-g"></canvas>`;p.a=[[],[],[]];p.g=[[],[],[]]},
 event(p,ev){if(ev.kind!=='sample')return;const d=ev.data;['ax','ay','az'].forEach((k,i)=>{if(d[k]!=null)ring(p.a[i],d[k],200)});['gx','gy','gz'].forEach((k,i)=>{if(d[k]!=null)ring(p.g[i],d[k],200)})},
 att(v){let roll=v.roll,pitch=v.pitch;if(roll==null&&v.ay!=null&&v.az!=null)roll=Math.atan2(v.ay,v.az)*180/Math.PI;if(pitch==null&&v.ax!=null&&v.ay!=null&&v.az!=null)pitch=Math.atan2(-v.ax,Math.hypot(v.ay,v.az))*180/Math.PI;
  let hd=v.heading??v.yaw;if(hd==null&&v.mx!=null&&v.my!=null)hd=(Math.atan2(v.my,v.mx)*180/Math.PI+360)%360;return {roll,pitch,hd}},
 update(p,s){const v=s.values,{roll,pitch,hd}=this.att(v);const mag=v.ax!=null&&v.ay!==null&&v.az!==null?Math.hypot(v.ax,v.ay||0,v.az||0):null;
  p.body.querySelector('.imu-kv').innerHTML=[['Roll',roll!=null?fmt(roll)+'°':'—'],['Pitch',pitch!=null?fmt(pitch)+'°':'—'],['Heading',hd!=null?fmt(hd,0)+'°':'—'],['|a|',mag!=null?fmt(mag,2):'—'],['Motion',mag==null?'—':Math.abs(mag-(mag>5?9.81:1))<(mag>5?.6:.06)?'Still':'Moving']].map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('')},
 draw(p,now,s){const {roll,pitch,hd}=this.att(s.values);const {ctx,w,h}=fit(p.body.querySelector('.imu-att'));ctx.clearRect(0,0,w,h);const cx=w/2,cy=h/2,R=Math.min(w,h)/2-4;
  ctx.save();ctx.beginPath();ctx.arc(cx,cy,R,0,TAU);ctx.clip();ctx.translate(cx,cy);ctx.rotate(-(roll||0)*Math.PI/180);const off=clamp(pitch||0,-60,60)/60*R;
  ctx.fillStyle=alpha(COL.ble,.18);ctx.fillRect(-2*R,-2*R,4*R,2*R+off);ctx.fillStyle=alpha(COL.warn,.12);ctx.fillRect(-2*R,off,4*R,2*R);ctx.strokeStyle=COL.fg;ctx.beginPath();ctx.moveTo(-2*R,off);ctx.lineTo(2*R,off);ctx.stroke();
  ctx.strokeStyle=alpha(COL.fg,.3);for(const d of [-20,-10,10,20]){const y=off-d/60*R;ctx.beginPath();ctx.moveTo(-R*.2,y);ctx.lineTo(R*.2,y);ctx.stroke()}ctx.restore();
  ctx.strokeStyle=COL.line2;ctx.beginPath();ctx.arc(cx,cy,R,0,TAU);ctx.stroke();ctx.strokeStyle=COL.warn;ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(cx-R*.45,cy);ctx.lineTo(cx-R*.12,cy);ctx.moveTo(cx+R*.12,cy);ctx.lineTo(cx+R*.45,cy);ctx.stroke();ctx.lineWidth=1;
  if(hd!=null){const a=hd*Math.PI/180;ctx.fillStyle=COL.crit;ctx.beginPath();ctx.arc(cx+Math.sin(a)*(R-4),cy-Math.cos(a)*(R-4),3,0,TAU);ctx.fill()}
  if(roll==null){ctx.fillStyle=COL.dim;ctx.font=`10px ${SANS}`;ctx.textAlign='center';ctx.fillText('no attitude',cx,cy+R*.6)}
  chart(p.body.querySelector('.imu-a'),[{data:p.a[0],color:COL.crit},{data:p.a[1],color:COL.ok},{data:p.a[2],color:COL.ble}]);
  chart(p.body.querySelector('.imu-g'),[{data:p.g[0],color:COL.crit},{data:p.g[1],color:COL.ok},{data:p.g[2],color:COL.ble}])}};

/* Tile presets: environment, air quality, power, generic */
const UNITS={temp:['Temperature','°C'],hum:['Humidity','%'],pres:['Pressure','hPa'],lux:['Light','lx'],gas:['Gas resistance','Ω'],iaq:['IAQ',''],uv:['UV index',''],alt:['Altitude','m'],dew:['Dew point','°C'],
 co2:['CO₂','ppm'],voc:['VOC','ppb'],pm1:['PM1','µg/m³'],pm25:['PM2.5','µg/m³'],pm10:['PM10','µg/m³'],vbat:['Battery','V'],soc:['Charge','%'],ma:['Current','mA'],charging:['Charging',''],trend_mv_min:['Trend','mV/min']};
const BANDS={co2:[800,1200],pm25:[15,35],pm10:[45,100],voc:[220,660],iaq:[100,200],temp:[35,45]};
function tilePanel(span,extra){return {span,title:s=>s.label,
 build(p){p.body.innerHTML=`${extra?'<canvas class="t-gauge"></canvas>':''}<div class="tiles t-grid"></div>`;p.hist={}},
 event(p,ev){if(ev.kind!=='sample')return;for(const [k,v] of Object.entries(ev.data)){if(typeof v!=='number')continue;(p.hist[k]=p.hist[k]||[]);ring(p.hist[k],v,120)}},
 fields(s){const v={...s.values};if(v.temp!=null&&v.hum!=null){const a=17.62,b=243.12,g=Math.log(v.hum/100)+a*v.temp/(b+v.temp);v.dew=b*g/(a-g)}if(v.vbat!=null&&v.soc==null&&v.vbat>2.5&&v.vbat<4.5)v.soc_est=clamp((v.vbat-3.3)/(4.15-3.3)*100,0,100);return v},
 update(p,s){const v=this.fields(s),g=p.body.querySelector('.t-grid');const keys=Object.keys(v).filter(k=>(typeof v[k]==='number'||v[k]===null)&&k!=='soc_est');
  if(p.keys!==keys.join()){p.keys=keys.join();g.innerHTML=keys.map(k=>`<div data-k="${esc(k)}"><span class="lbl">${esc((UNITS[k]||[k])[0])}</span><b></b><canvas></canvas></div>`).join('')}
  for(const k of keys){const el=g.querySelector(`[data-k="${CSS.escape(k)}"]`);if(!el)continue;const u=(UNITS[k]||[,''])[1],x=v[k],band=BANDS[k];
   const b=el.querySelector('b');b.innerHTML=`${fmt(x,Math.abs(x)<10?2:1)}${u?`<small>${u}</small>`:''}`;b.className=band&&x!=null?(x>=band[1]?'c-crit':x>=band[0]?'c-warn':''):''}
  p.v=v},
 draw(p){const g=p.body.querySelector('.t-grid');for(const el of g.children){const k=el.dataset.k,h=p.hist[k];if(h&&h.length>1)chart(el.querySelector('canvas'),[{data:h,color:COL.mid}],{bare:true})}
  if(extra&&p.v){const {ctx,w,h}=fit(p.body.querySelector('.t-gauge'));ctx.clearRect(0,0,w,h);const pct=p.v.soc??p.v.soc_est;const bw=Math.min(w-20,180),bh=26,x=(w-bw)/2,y=(h-bh)/2;
   ctx.strokeStyle=COL.mid;ctx.strokeRect(x+.5,y+.5,bw,bh);ctx.fillStyle=COL.mid;ctx.fillRect(x+bw+1,y+bh*.3,4,bh*.4);
   if(pct!=null){ctx.fillStyle=pct<20?COL.crit:pct<40?COL.warn:COL.ok;ctx.fillRect(x+3,y+3,(bw-5)*pct/100,bh-5);ctx.fillStyle=COL.fg;ctx.font=`500 12px ${MONO}`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(`${Math.round(pct)}%${p.v.soc==null?' est.':''}${p.v.charging?' ⚡':''}${typeof p.v.state==='string'?' · '+p.v.state.toLowerCase():''}`,w/2,y+bh/2)}}}
}}
PANELS.env=tilePanel(3);PANELS.air=tilePanel(3);PANELS.power=tilePanel(3,true);
/* gps-lab trip: big speed, the numbers, and speed and distance over time */
PANELS.trip={span:3,title:()=>'Trip',
 build(p){p.body.innerHTML=`<div class="trip-top"><b class="trip-spd">—</b><span class="lbl">km/h</span></div><div class="kv kv2 trip-kv"></div><span class="lbl">Speed, km/h</span><canvas class="g-ch trip-ch"></canvas>${legend([[COL.ok,'speed'],[COL.dim,'moving average']])}`;p.spd=[];p.avg=[]},
 event(p,ev){if(ev.kind!=='sample')return;const d=ev.data;if(typeof d.speed_kmh==='number')ring(p.spd,d.speed_kmh,180);if(typeof d.avg_kmh==='number')ring(p.avg,d.avg_kmh,180)},
 update(p,s){const v=s.values,q=x=>p.body.querySelector(x);q('.trip-spd').textContent=v.speed_kmh!=null?fmt(v.speed_kmh):'—';
  const mm=v.moving_min,tm=mm==null?'—':mm<60?`${Math.floor(mm)}:${String(Math.round(mm%1*60)).padStart(2,'0')}`:`${Math.floor(mm/60)}h ${String(Math.round(mm%60)).padStart(2,'0')}m`;
  const rows=[['Distance',v.dist_km!=null?(v.dist_km<1?fmt(v.dist_km*1000,0)+' m':fmt(v.dist_km,2)+' km'):'—'],['Moving time',tm],['Max speed',v.max_kmh!=null?fmt(v.max_kmh)+' km/h':'—'],
   ['Moving average',v.avg_kmh!=null?fmt(v.avg_kmh)+' km/h':'—'],['Climb',v.gain_m!=null?'+'+fmt(v.gain_m,0)+' m':'—'],['Descent',v.loss_m!=null?'−'+fmt(v.loss_m,0)+' m':'—']];
  const html=rows.map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('');const kv=q('.trip-kv');if(kv.dataset.h!==html){kv.innerHTML=html;kv.dataset.h=html}},
 draw(p){if(p.spd.length>1)chart(p.body.querySelector('.trip-ch'),[{data:p.avg,color:COL.dim},{data:p.spd,color:COL.ok}],{min:0})}};

/* gps-lab accuracy: the CEP circles drawn to scale, and how they settle over time */
PANELS.fix_quality={span:3,title:()=>'GPS accuracy',
 build(p){p.body.innerHTML=`<canvas class="acc-c"></canvas><div class="kv kv2 acc-kv"></div><span class="lbl">CEP over time, m</span><canvas class="g-ch acc-ch"></canvas>${legend([[COL.ok,'50 %'],[COL.warn,'95 %']])}
  <div class="note">Measured while the board stands still. Half of all fixes land inside the 50 % circle, 95 % inside the outer one. Leave the board in one place for a couple of minutes for a fair number.</div>`;p.c50=[];p.c95=[]},
 event(p,ev){if(ev.kind!=='sample')return;const d=ev.data;if(typeof d.cep50_m==='number')ring(p.c50,d.cep50_m,180);if(typeof d.cep95_m==='number')ring(p.c95,d.cep95_m,180)},
 update(p,s){const v=s.values;p.v=v;
  const rows=[['CEP 50 %',v.cep50_m!=null?fmt(v.cep50_m,1)+' m':'—'],['CEP 95 %',v.cep95_m!=null?fmt(v.cep95_m,1)+' m':'—'],['2DRMS',v.drms2_m!=null?fmt(v.drms2_m,1)+' m':'—'],
   ['Vertical spread',v.vsd_m!=null?'±'+fmt(v.vsd_m,1)+' m':'—'],['Fixes',v.n??'—'],['HDOP',v.hdop!=null?fmt(v.hdop):'—'],['Time to first fix',v.ttff_s!=null?fmt(v.ttff_s,0)+' s':'—']];
  const html=rows.map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('');const kv=p.body.querySelector('.acc-kv');if(kv.dataset.h!==html){kv.innerHTML=html;kv.dataset.h=html}},
 draw(p){const v=p.v||{};const {ctx,w,h}=fit(p.body.querySelector('.acc-c'));ctx.clearRect(0,0,w,h);if(w<40)return;const cx=w/2,cy=h/2,R=Math.min(w,h)/2-10;
  ctx.strokeStyle=alpha(COL.fg,.08);ctx.beginPath();ctx.moveTo(cx-R,cy);ctx.lineTo(cx+R,cy);ctx.moveTo(cx,cy-R);ctx.lineTo(cx,cy+R);ctx.stroke();
  ctx.font=`9px ${MONO}`;ctx.textBaseline='middle';
  if(v.cep95_m==null){ctx.fillStyle=COL.dim;ctx.textAlign='center';ctx.fillText('Waiting for fixes while still',cx,cy);return}
  const top=Math.max(v.drms2_m||0,v.cep95_m,.5),k=R/top;
  const circ=(r,c,lab,deg,dash)=>{ctx.setLineDash(dash||[]);ctx.strokeStyle=c;ctx.beginPath();ctx.arc(cx,cy,r*k,0,TAU);ctx.stroke();ctx.setLineDash([]);const t=deg*Math.PI/180;ctx.fillStyle=c;ctx.textAlign='left';ctx.fillText(lab,cx+Math.cos(t)*r*k+5,cy+Math.sin(t)*r*k)};
  if(v.drms2_m)circ(v.drms2_m,alpha(COL.fg,.45),`2DRMS ${fmt(v.drms2_m,1)} m`,35,[3,4]);
  circ(v.cep95_m,COL.warn,`95 % ${fmt(v.cep95_m,1)} m`,-35);circ(v.cep50_m,COL.ok,`50 % ${fmt(v.cep50_m,1)} m`,-70);
  ctx.fillStyle=COL.fg;ctx.fillRect(cx-2,cy-2,4,4);
  if(p.c50.length>1)chart(p.body.querySelector('.acc-ch'),[{data:p.c95,color:COL.warn},{data:p.c50,color:COL.ok}],{min:0})}};

/* Home waypoint: arrow, distance and bearing back to the spot saved on the board's HOME page */
const CARD=['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
PANELS.nav={span:3,title:()=>'Home waypoint',
 build(p){p.body.innerHTML=`<canvas class="nav-c"></canvas><div class="kv kv2 nav-kv"></div><div class="note">North is up. The arrow points from where the board is now to the spot saved on its HOME page.</div>`},
 update(p,s){const v=s.values;p.v=v;const d=v.dist_m;
  const rows=[['Distance',d==null?'—':d<1000?fmt(d,0)+' m':fmt(d/1000,2)+' km'],['Bearing',v.bearing!=null?`${fmt(v.bearing,0)}° ${CARD[Math.round(v.bearing/22.5)%16]}`:'—'],
   ['Height to go',v.dalt_m!=null?(v.dalt_m>0?'+':'')+fmt(v.dalt_m,0)+' m':'—'],['ETA',v.eta_min!=null?fmt(v.eta_min,0)+' min':'—']];
  const html=rows.map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('');const kv=p.body.querySelector('.nav-kv');if(kv.dataset.h!==html){kv.innerHTML=html;kv.dataset.h=html}},
 draw(p){const v=p.v||{};const {ctx,w,h}=fit(p.body.querySelector('.nav-c'));ctx.clearRect(0,0,w,h);if(w<40)return;const cx=w/2,cy=h/2,R=Math.min(w,h)/2-14;
  ctx.strokeStyle=alpha(COL.fg,.15);ctx.beginPath();ctx.arc(cx,cy,R,0,TAU);ctx.stroke();
  for(let a=0;a<360;a+=30){const t=a*Math.PI/180,l=a%90?4:8;ctx.beginPath();ctx.moveTo(cx+Math.sin(t)*(R-l),cy-Math.cos(t)*(R-l));ctx.lineTo(cx+Math.sin(t)*R,cy-Math.cos(t)*R);ctx.stroke()}
  ctx.font=`9px ${MONO}`;ctx.fillStyle=COL.dim;ctx.textAlign='center';ctx.textBaseline='middle';[['N',0,-1],['E',1,0],['S',0,1],['W',-1,0]].forEach(([l,x,y])=>ctx.fillText(l,cx+x*(R+8),cy+y*(R+8)));
  if(v.bearing==null){ctx.fillText('Waiting for a fix',cx,cy);return}
  if(v.dist_m!=null&&v.dist_m<8){ctx.fillStyle=COL.ok;ctx.beginPath();ctx.arc(cx,cy,6,0,TAU);ctx.fill();ctx.fillStyle=COL.fg;ctx.fillText('Here',cx,cy+18);return}
  const a=v.bearing*Math.PI/180,dx=Math.sin(a),dy=-Math.cos(a);ctx.strokeStyle=COL.ok;ctx.fillStyle=COL.ok;ctx.lineWidth=3;
  ctx.beginPath();ctx.moveTo(cx-dx*R*.55,cy-dy*R*.55);ctx.lineTo(cx+dx*(R-16),cy+dy*(R-16));ctx.stroke();ctx.lineWidth=1;
  const hx=cx+dx*(R-18),hy=cy+dy*(R-18);ctx.beginPath();ctx.moveTo(cx+dx*(R-3),cy+dy*(R-3));ctx.lineTo(hx-dy*8,hy+dx*8);ctx.lineTo(hx+dy*8,hy-dx*8);ctx.closePath();ctx.fill()}};

/* Antenna SWR estimate. The board can't measure reflected power; it reports how far a steady
   reference signal sits below a baseline saved with a good antenna, and turns that drop into SWR. */
const SWR_ZONES=[[1,1.5,'ok'],[1.5,2,'mid'],[2,3,'warn'],[3,6,'crit']];
PANELS.swr={span:3,title:()=>'Antenna SWR (estimate)',
 build(p){p.body.innerHTML=`<canvas class="swr-g"></canvas><div class="kv kv2 swr-kv"></div><span class="lbl">Mismatch loss over time, dB</span><canvas class="g-ch swr-ch"></canvas>
   <div class="note">Estimated, not measured. The board has no directional coupler, so it can't see reflected power. It compares a steady reference signal with the baseline saved on its SWR page and treats any drop as mismatch loss, so cable loss, antenna position and fading count too.</div>`;p.loss=[]},
 event(p,ev){if(ev.kind!=='sample')return;if(typeof ev.data.loss_db==='number')ring(p.loss,Math.max(0,ev.data.loss_db),240)},
 update(p,s){const v=s.values;p.v=v;const ok=x=>x!=null&&x>-900;
  const rows=[['SWR',v.swr!=null?fmt(v.swr,2)+' : 1':'—'],['Return loss',v.rl_db!=null?fmt(v.rl_db,1)+' dB':'—'],['Mismatch loss',v.loss_db!=null?fmt(Math.max(0,v.loss_db),2)+' dB':'—'],
   ['|Γ|',v.gamma!=null?fmt(v.gamma,3):'—'],['Reference',ok(v.ref_dbm)?fmt(v.ref_dbm,1)+' dBm':'—'],['Baseline',v.base_dbm!=null?fmt(v.base_dbm,1)+' dBm':'—'],
   ['Spread',v.sd_db!=null?fmt(v.sd_db,1)+' dB':'—'],['Floor',ok(v.floor_dbm)?fmt(v.floor_dbm,0)+' dBm':'—'],['State',esc(v.state||'—')]];
  const html=rows.map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('');const kv=p.body.querySelector('.swr-kv');if(kv.dataset.h!==html){kv.innerHTML=html;kv.dataset.h=html}},
 draw(p){const v=p.v||{};const {ctx,w,h}=fit(p.body.querySelector('.swr-g'));ctx.clearRect(0,0,w,h);if(w<40)return;
  const cx=w/2,cy=h-10,R=Math.max(20,Math.min(w/2-22,h-24)),ang=s=>Math.PI+clamp(Math.log(s)/Math.log(6),0,1)*Math.PI;
  for(const [a,b,c] of SWR_ZONES){ctx.beginPath();ctx.arc(cx,cy,R,ang(a),ang(b));ctx.strokeStyle=alpha(COL[c],.8);ctx.lineWidth=6;ctx.stroke()}
  ctx.lineWidth=1;ctx.fillStyle=COL.dim;ctx.font=`9px ${MONO}`;ctx.textAlign='center';ctx.textBaseline='middle';
  for(const t of [1,1.5,2,3,6]){const a=ang(t);ctx.fillText(t===6?'6+':String(t),cx+Math.cos(a)*(R+13),cy+Math.sin(a)*(R+13))}
  if(v.swr!=null){const a=ang(v.swr);ctx.strokeStyle=COL.fg;ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(cx,cy);ctx.lineTo(cx+Math.cos(a)*(R-9),cy+Math.sin(a)*(R-9));ctx.stroke();ctx.lineWidth=1;
   ctx.fillStyle=COL.fg;ctx.font=`500 16px ${MONO}`;ctx.fillText(v.swr>=9.95?'>10':fmt(v.swr,2),cx,cy-R*.45)}
  else{ctx.fillStyle=COL.dim;ctx.font=`11px ${SANS}`;ctx.fillText(v.state==='NO BASE'?'Save a baseline on the board':v.state==='NO REF'?'No steady reference signal':'Waiting for data',cx,cy-R*.45)}
  ctx.beginPath();ctx.arc(cx,cy,3,0,TAU);ctx.fillStyle=COL.fg;ctx.fill();
  if(p.loss.length>1)chart(p.body.querySelector('.swr-ch'),[{data:p.loss,color:COL.warn}],{min:0})}};
PANELS.generic={span:4,title:s=>s.label||'Data',
 build(p){p.body.innerHTML=`<canvas class="g-ch"></canvas><div class="g-leg"></div><div class="tiles t-grid"></div>`;p.hist={}},
 event(p,ev){if(ev.kind!=='sample')return;for(const [k,v] of Object.entries(ev.data))if(typeof v==='number'){(p.hist[k]=p.hist[k]||[]);ring(p.hist[k],v,200)}},
 cols:[COL.fg,COL.ble,COL.ok,COL.warn,COL.crit,COL.mid],
 update(p,s){const keys=Object.keys(s.values).filter(k=>typeof s.values[k]==='number'||s.values[k]===null);p.body.querySelector('.g-leg').innerHTML=legend(Object.keys(p.hist).slice(0,6).map((k,i)=>[this.cols[i],k]));
  p.body.querySelector('.t-grid').innerHTML=keys.slice(0,12).map(k=>`<div><span class="lbl">${esc(k)}</span><b>${fmt(s.values[k],2)}</b></div>`).join('')},
 draw(p){const keys=Object.keys(p.hist).slice(0,6);chart(p.body.querySelector('.g-ch'),keys.map((k,i)=>({data:p.hist[k],color:this.cols[i]})))}};

/* Meshtastic */
PANELS.mesh={span:3,title:()=>'Meshtastic',
 build(p){p.body.innerHTML=`<div class="kv kv2 m-kv"></div><div class="note">This board runs Meshtastic. Its mesh data travels in protobuf frames, which need the Meshtastic app or Python CLI to decode. Spectra shows what it can read from the log output.</div><div class="m-nodes c-dim"></div>`},
 update(p,s){const v=s.values;p.body.querySelector('.m-kv').innerHTML=[['Log lines',v.log_lines??0],['API frames',v.frames??0],['Nodes heard',(v.nodes||[]).length],['Last RSSI',v.rssi!=null?fmt(v.rssi,0)+' dBm':'—'],['Last SNR',v.snr!=null?fmt(v.snr)+' dB':'—']].map(([k,x])=>`<div><span class="lbl">${k}</span><b>${x}</b></div>`).join('');
  p.body.querySelector('.m-nodes').textContent=(v.nodes||[]).slice(-12).map(n=>'!'+n).join('  ')}};

/* Console: every line the device printed, tagged with the parser that took it */
const CONSOLE={span:3,title:()=>'Serial console',
 build(p){p.body.innerHTML=`<div class="term hw-term"></div>`;p.term=p.body.firstChild},
 line(p,ev){const el=p.term,near=el.scrollHeight-el.scrollTop-el.clientHeight<40;const d=document.createElement('div');d.className='ln';const pr=ev.data.p;
  d.innerHTML=`<span class="t">${hhmmss(ev.t)}</span> <span class="${pr?'c-ok':'c-dim'}">${esc((pr||'text').slice(0,6).padEnd(6))}</span> ${esc(ev.data.text)}`;el.appendChild(d);while(el.children.length>200)el.firstChild.remove();if(near)el.scrollTop=el.scrollHeight}};

/* Hardware the board has but the firmware is not reporting */
const HINTS={
 gps:'Forward the GNSS module\'s NMEA sentences to USB serial (Serial.write from the GNSS UART), or print {"type":"gps","lat":..,"lon":..} lines.',
 lora_rx:'Print received packets, e.g. RadioLib\'s receive example output, or {"type":"lora_rx","rssi":-70,"snr":8,"data":"..."}.',
 rf_sweep:'Print sweep lines: S,<millis>,<MHz>,<step MHz>,<n>,<rssi_1>,...,<rssi_n>.',
 power:'Print battery voltage, e.g. vbat=4.02 or {"type":"power","v":4.02,"pct":88}.',
 imu:'Print ax=.. ay=.. az=.. gx=.. gy=.. gz=.. or {"type":"imu",...}.',
 env:'Print temp=.. hum=.. pres=.. or {"type":"env","t":..,"h":..,"p":..}.',
 air:'Print co2=.. pm25=.. or {"type":"air",...}.',mesh:'Meshtastic firmware reports itself automatically.',generic:'Any key=value or JSON numbers appear here.'};
const TYPE_NAME={swr:'Antenna SWR',trip:'GPS trip',nav:'Home waypoint',fix_quality:'GPS accuracy',gps:'GNSS',lora_rx:'LoRa packets',rf_sweep:'RF sweep',power:'Battery',imu:'IMU',env:'Environment',air:'Air quality',mesh:'Meshtastic',generic:'Data'};
const MISSING={span:3,title:()=>'Not reported yet',
 update(p,types,board){p.body.innerHTML=`<p class="c-dim hw-p">${esc(board.name)} has this hardware, but the firmware is not printing it. Each panel appears by itself once the data arrives.</p>`+
  types.map(t=>`<div class="miss"><b>${TYPE_NAME[t]||t}</b><span>${esc(HINTS[t]||'')}</span></div>`).join('')+`<p class="c-dim hw-p">Format details: docs/device-protocol.md</p>`}};

/* ---------- device blocks ---------- */
function boardFor(d){
  const B=HW.boards,pick=BOARD_PICK[d.key];
  if(pick&&B[pick])return {b:B[pick],how:'picked'};
  if(d.hello&&B[d.hello.board])return {b:B[d.hello.board],how:'hello'};
  const seen=new Set(d.sensors.map(s=>s.type));
  const cands=d.candidates.map(id=>B[id]).filter(Boolean);
  const scored=cands.map((b,i)=>({b,i,sc:[...seen].filter(t=>b.sensors.includes(t)).length})).sort((a,z)=>z.sc-a.sc||a.i-z.i);
  const top=scored[0];if(!top)return {b:B.serial_generic,how:'guess'};
  return {b:top.b,how:cands.filter(b=>b.maker!=='Generic').length===1?'usb':'guess'};
}
function makePanel(dev,key,preset,title){
  const el=document.createElement('section');el.className='p hp s'+preset.span;el.dataset.k=key;
  el.innerHTML=`<div class="ph"><h2></h2><span class="meta"></span></div><div class="pb"></div>`;
  const p={el,body:el.querySelector('.pb'),h:el.querySelector('h2'),meta:el.querySelector('.meta'),preset};p.h.textContent=title;
  if(preset.build)preset.build(p,dev);return p;
}
function ensureDev(d){
  let D=HW.devs.get(d.id);
  if(!D){
    const el=document.createElement('div');el.className='hwdev';el.dataset.id=d.id;
    el.innerHTML=`<div class="hwbar"><span class="led"></span><div class="hwid"><b class="hwname"></b><span class="hwsub"></span></div>
      <dl class="hwstats"></dl><div class="hwctl"><label class="lbl">Board<select class="hw-board"></select></label><label class="lbl hw-baudw">Baud<select class="hw-baud"></select></label><button class="btn hw-rel" type="button"></button></div></div>
      <div class="hwmsg"></div><div class="hwgrid"></div>`;
    $('#hwDevs').appendChild(el);
    D={id:d.id,key:d.key,el,grid:el.querySelector('.hwgrid'),panels:new Map(),console:null,missing:null,pub:d};
    D.console=makePanel(D,'__console',CONSOLE,'Serial console');
    el.querySelector('.hw-board').onchange=e=>{const v=e.target.value;if(v)BOARD_PICK[D.key]=v;else delete BOARD_PICK[D.key];save('spectra.boards',BOARD_PICK);render(D)};
    el.querySelector('.hw-baud').onchange=e=>cmd({id:D.id,action:'baud',baud:+e.target.value});
    el.querySelector('.hw-rel').onclick=()=>cmd({id:D.id,action:['released','ended'].includes(D.pub.state)?'attach':'release'});
    HW.devs.set(d.id,D);
  }
  D.pub=d;return D;
}
async function cmd(body){
  try{const r=await fetch('api/hw',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);
    const D=HW.devs.get(body.id);if(D){D.pub=j;render(D)}}catch(e){SP.log('hw','tg-r',`device command failed: ${esc(e.message)}`)}
}
const STATE_TXT={live:['ok','Receiving'],listening:['wait','Listening'],silent:['wait','Connected, no data'],opening:['wait','Opening'],baud:['wait','Finding baud rate'],busy:['err','In use by another program'],error:['err','Error'],released:['off','Released'],ended:['off','Recording ended']};
function render(D){
  const d=D.pub,{b,how}=boardFor(d),el=D.el,now=Date.now()/1000-HW.skew;
  const name=(d.hello&&d.hello.name)||b.name;
  el.querySelector('.hwname').textContent=name+(how==='guess'?' ?':'');
  el.querySelector('.hwname').title=how==='guess'?'Best guess from the USB ID and the data it sends. Pick the board to confirm.':'';
  {let tx=el.querySelector('.hwtx');const rx=d.hello&&d.hello.tx===false;if(rx&&!tx){tx=document.createElement('span');tx.className='hwtx';tx.textContent='Receive only';tx.title='This firmware has no transmit code: the LoRa radio is asleep and its amplifier is powered off. Safe without a LoRa antenna.';el.querySelector('.hwname').after(tx)}else if(!rx&&tx)tx.remove()}
  el.querySelector('.hwsub').textContent=[d.port,d.usb?d.usb.bridge:d.description,d.vid?`${d.vid}:${d.pid}`:'',b.mcu,b.radio].filter(Boolean).join(' · ');
  const [lc,st]=d.replay&&d.state==='released'?['off','Stopped']:d.replay&&d.state==='live'?['ok','Playing recording']:STATE_TXT[d.state]||['wait',d.state];el.querySelector('.led').className='led '+(lc==='ok'?'':lc);
  el.querySelector('.hwstats').innerHTML=[['State',st],['Lines/s',d.rate],['Data',d.bytes>1e6?(d.bytes/1e6).toFixed(1)+' MB':(d.bytes/1e3).toFixed(1)+' kB'],['Formats',d.protocols.map(p=>p.name.replace(/ \(.*\)/,'')).join(', ')||'—']]
    .map(([k,v])=>`<div><dt>${k}</dt><dd>${esc(String(v))}</dd></div>`).join('');
  const sel=el.querySelector('.hw-board'),opts=d.candidates.filter(id=>HW.boards[id]);
  const all=Object.values(HW.boards).filter(x=>!opts.includes(x.id));
  const want=BOARD_PICK[d.key]||'';
  const html=`<option value="">${how==='guess'?'Guess: ':'Auto: '}${esc(b.name)}</option><optgroup label="Matches this USB ID">${opts.map(id=>`<option value="${id}">${esc(HW.boards[id].name)}</option>`).join('')}</optgroup><optgroup label="Other presets">${all.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</optgroup>`;
  if(sel.dataset.h!==html){sel.innerHTML=html;sel.dataset.h=html}sel.value=want;
  const bw=el.querySelector('.hw-baudw'),bs=el.querySelector('.hw-baud');bw.hidden=d.native_usb;
  if(!d.native_usb){const bh=[4800,9600,19200,38400,57600,115200,230400,460800,921600].map(x=>`<option${x===d.baud?' selected':''}>${x}</option>`).join('');if(bs.dataset.h!==bh){bs.innerHTML=bh;bs.dataset.h=bh}}
  const rel=el.querySelector('.hw-rel');rel.textContent=d.state==='released'?'Attach':'Release port';rel.title=d.state==='released'?'Start listening to this port again':'Let another program (Arduino IDE, esptool, Meshtastic) use this port';
  if(d.replay){const off=d.state==='released'||d.state==='ended';rel.textContent=off?'Play again':'Stop';rel.title=off?'Play the recording from the start':'Stop playing this recording'}
  const msg=d.replay?esc(d.error||''):d.state==='released'?'Port released. Flash firmware or open it elsewhere, then press Attach.':d.state==='busy'?'Another program has this port open. Close it (serial monitor, flasher) and Spectra will pick it up.':d.state==='error'?esc(d.error||''):d.state==='silent'?`Connected but nothing received yet${d.native_usb?'':` at ${d.baud} baud`}. The firmware may not print anything over USB.`:'';
  el.querySelector('.hwmsg').innerHTML=msg;el.querySelector('.hwmsg').hidden=!msg;
  // sensor panels
  const want_=new Map();
  for(const s of d.sensors){const pr=PANELS[s.type]||PANELS.generic;want_.set(s.id,{s,pr})}
  for(const [sid,{s,pr}] of want_){let p=D.panels.get(sid);if(!p){p=makePanel(D,sid,pr,pr.title(s));D.panels.set(sid,p)}p.s=s;p.meta.textContent=`${s.count.toLocaleString('en-US')} · ${now-s.t<3?'live':Math.round(now-s.t)+'s ago'}`;if(pr.update)safely(p,()=>pr.update(p,s,now))}
  for(const [sid,p] of D.panels)if(!want_.has(sid)){p.el.remove();D.panels.delete(sid)}
  const seen=new Set(d.sensors.map(s=>s.type)),off=new Set(d.hello&&Array.isArray(d.hello.off)?d.hello.off:[]),missing=(b.sensors||[]).filter(t=>!seen.has(t)&&!off.has(t)&&!(t==='lora_rx'&&seen.has('mesh')));
  if(missing.length&&d.state!=='released'){if(!D.missing)D.missing=makePanel(D,'__missing',MISSING,'Not reported yet');MISSING.update(D.missing,missing,b)}else if(D.missing){D.missing.el.remove();D.missing=null}
  const order=[...D.panels.values()].sort((a,z)=>z.preset.span-a.preset.span);if(D.missing)order.push(D.missing);order.push(D.console);
  order.forEach((p,i)=>{if(D.grid.children[i]!==p.el)D.grid.insertBefore(p.el,D.grid.children[i]||null)});
  let used=0,prev=null;
  for(const p of order){const sp=p.preset.span;if(used+sp>12&&prev){prev.el.style.setProperty('--span',prev.preset.span+12-used);used=0}p.el.style.setProperty('--span',sp);used+=sp;prev=p}
  if(prev&&used<12)prev.el.style.setProperty('--span',prev.preset.span+12-used);
  el.classList.toggle('released',d.state==='released');
}

/* ---------- polling ---------- */
async function loadPresets(){
  try{const r=await fetch('api/hw/presets',{cache:'no-store'});if(!r.ok)return false;const j=await r.json();j.boards.forEach(b=>HW.boards[b.id]=b);HW.presets=j;return true}catch(e){return false}
}
async function poll(){
  if(HW.busy||SP.isPaused())return;HW.busy=true;
  try{
    const r=await fetch('api/hw?since='+HW.seq,{cache:'no-store'});if(!r.ok)throw 0;const st=await r.json();HW.ok=true;
    HW.skew=Date.now()/1000-st.now;
    if(st.reset){for(const D of HW.devs.values())D.el.remove();HW.devs.clear()}
    const ids=new Set();
    for(const d of st.devices){ids.add(d.id);ensureDev(d)}
    for(const [id,D] of HW.devs)if(!ids.has(id)){D.el.remove();HW.devs.delete(id)}
    for(const ev of st.events){const D=HW.devs.get(ev.dev);if(!D)continue;
      if(ev.kind==='line'){CONSOLE.line(D.console,ev);continue}
      let p=D.panels.get(ev.sid);if(!p){const s=D.pub.sensors.find(x=>x.id===ev.sid);if(!s)continue;const pr=PANELS[s.type]||PANELS.generic;p=makePanel(D,ev.sid,pr,pr.title(s));p.s=s;D.panels.set(ev.sid,p)}
      if(p.preset.event)safely(p,()=>p.preset.event(p,ev))}
    HW.seq=st.seq;
    for(const D of HW.devs.values())safely(D,()=>render(D));
    const n=HW.devs.size;$('#hw').hidden=!n;
    $('#hwMeta').textContent=n?`${n} connected${st.ignored.length?` · ${st.ignored.length} other port${st.ignored.length>1?'s':''} skipped`:''}`:'';
    const lu=$('#ledU');if(lu){const live=[...HW.devs.values()].some(D=>D.pub.state==='live');lu.className='led'+(n?(live?'':' wait'):' off');lu.title=n?`${n} USB device${n>1?'s':''}`:'No USB devices'}
  }catch(e){HW.ok=false;$('#hw').hidden=true;const lu=$('#ledU');if(lu){lu.className='led off';lu.title='Sensor not running'}}
  finally{HW.busy=false}
}

/* ---------- drawing loop ---------- */
let lastTick=0,lastDraw=0;
function frame(t){
  if(!$('#hw').hidden&&!SP.isPaused()){
    const now=Date.now()/1000-HW.skew;
    if(t-lastTick>300){lastTick=t;for(const D of HW.devs.values())for(const p of D.panels.values())if(p.preset.tick)safely(p,()=>p.preset.tick(p,now))}
    if(t-lastDraw>(REDUCE?500:50)){lastDraw=t;for(const D of HW.devs.values())for(const p of D.panels.values())if(p.preset.draw&&p.s)safely(p,()=>p.preset.draw(p,now,p.s))}
  }
  requestAnimationFrame(frame);
}

SP.PANELS=PANELS; // for tests/panels.test.js
(async()=>{
  if(location.protocol==='file:')return;
  let ok=await loadPresets();
  while(!ok){await new Promise(r=>setTimeout(r,10000));ok=await loadPresets()}
  setInterval(poll,400);poll();requestAnimationFrame(frame);
})();
})();
