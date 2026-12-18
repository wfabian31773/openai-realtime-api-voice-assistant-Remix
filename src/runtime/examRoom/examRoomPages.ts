/**
 * The two pages of the exam room interpreter (examRoomInterpreter.ts). Plain
 * HTML and a little script, no build step: the room page runs all day on the
 * exam room's Windows computer (or an iPad); the scribe page on the scribe's.
 * `room` is a validated room name and `api` a path of the same characters, so
 * neither needs escaping beyond what is done here.
 */

import { EXAM_ROOM_MAX_LINES } from "./examRoomInterpreter";

const STYLE = `
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#0f1b2d;color:#f2f5f9}
  main{max-width:900px;margin:0 auto;padding:24px}
  h1{font-size:22px;margin:0 0 4px} .room{opacity:.7;margin:0 0 20px}
  .status{font-size:40px;font-weight:700;margin:16px 0}
  .on{color:#4ade80} .off{color:#94a3b8}
  button{font-size:22px;padding:14px 28px;border-radius:12px;border:0;margin:6px 8px 6px 0;cursor:pointer}
  .go{background:#2563eb;color:#fff} .stop{background:#dc2626;color:#fff} .quiet{background:#334155;color:#fff}
  #lines{margin-top:20px;background:#13243b;border-radius:12px;padding:12px;min-height:200px;max-height:60vh;overflow:auto}
  .heard{color:#cbd5e1;margin:6px 0} .said{color:#fff;font-weight:600;margin:6px 0 14px}
  .note{opacity:.7;font-size:14px;margin-top:12px}
`;

export function roomPageHtml(room: string, api: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Azul Interpreter</title><style>${STYLE}</style></head>
<body><main>
<h1>Azul Interpreter</h1><p class="room">Room: ${room}</p>
<div id="ready"><button class="go" id="enable">Tap once to get the interpreter ready</button>
<p class="note">Needed once each time this page is opened, so it can use the microphone and speaker.</p>
<p class="status off" id="micNote" hidden>No microphone. Allow the microphone for this page (the icon at the left of the address bar), check one is plugged in, then tap again.</p></div>
<div id="panel" hidden>
<div class="status off" id="status">Interpreter off</div>
<button class="go" id="start">Start interpreter</button><button class="stop" id="stop">Stop</button>
<p class="note">Your scribe can also start and stop it. Speak normally; it interprets any language to and from English.</p>
</div>
</main>
<audio id="voice" autoplay></audio>
<script>
const API=${JSON.stringify(api)};
// Every request gives up after 5 s, so a stalled server can't hold the page.
const post=(b)=>fetch(API,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b),signal:AbortSignal.timeout(5000)}).then(r=>r.ok?r.json():Promise.reject(r.status));
const STOP_RETRY_MS=20000;
// Start and Stop from this page go out one at a time, in the order pressed,
// so a Stop can't overtake the Start before it. Pressing Start cancels any
// Stop still retrying.
let chain=Promise.resolve(), stopTry=0;
const inOrder=(b)=>(chain=chain.catch(()=>{}).then(()=>post(b)));
function sendStart(){stopTry++;return inOrder({op:"start"});}
function sendStop(done,gaveUp){const my=++stopTry,at=Date.now();const go=()=>{if(my!==stopTry)return;inOrder({op:"stop"}).then(done).catch(()=>{if(my!==stopTry)return;if(Date.now()-at<STOP_RETRY_MS)setTimeout(go,2000);else gaveUp();});};go();}
// The microphone stays connected only while the server keeps saying "on":
// with no fresh answer for STALE_MS it hangs up on its own.
const STALE_MS=8000;
let pc=null, mic=null, on=false, gen=0, connecting=0, lastOk=0, polling=false, visit=0, live=0, held=false, pending=null;
const $=(id)=>document.getElementById(id);
const up=()=>!!pc&&pc.connectionState==="connected";
function show(){const s=$("status");s.textContent=up()?"Interpreter ON":pc?"Interpreter connecting...":(held&&on?"Stopping... (not confirmed yet)":on?"Interpreter starting...":"Interpreter off");s.className="status "+(pc||(on&&!held)?"on":"off");}
async function connect(){
  if(pc||connecting)return;
  const my=++gen; connecting=my;
  let p=null, m=null;
  // What is being set up, so Stop can release it at once.
  pending={close(){try{p&&p.close();}catch{} if(m)m.getTracks().forEach(t=>t.stop()); p=null; m=null;}};
  const stale=()=>my!==gen;
  try{
    const s=await post({op:"session"}); if(stale())return;
    const v=s.visit; if(v!==visit||held)return;
    p=new RTCPeerConnection();
    p.ontrack=(e)=>{$("voice").srcObject=e.streams[0];};
    m=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    if(stale())return;
    m.getTracks().forEach(t=>p.addTrack(t,m));
    // Mic unplugged or permission taken away: hang up; the next poll reconnects.
    const ownMic=m; ownMic.getTracks().forEach(t=>{t.onended=()=>{if(mic===ownMic||connecting===my)disconnect();};});
    const dc=p.createDataChannel("oai-events");
    dc.onmessage=(ev)=>{let e;try{e=JSON.parse(ev.data);}catch{return;}
      if(e.type==="conversation.item.input_audio_transcription.completed"&&e.transcript)post({op:"line",kind:"heard",text:e.transcript,visit:v}).catch(()=>{});
      if((e.type==="response.output_audio_transcript.done"||e.type==="response.audio_transcript.done")&&e.transcript)post({op:"line",kind:"said",text:e.transcript,visit:v}).catch(()=>{});};
    const offer=await p.createOffer(); await p.setLocalDescription(offer); if(stale())return;
    const r=await fetch("https://api.openai.com/v1/realtime/calls?model="+encodeURIComponent(s.model),{method:"POST",body:offer.sdp,headers:{Authorization:"Bearer "+s.key,"Content-Type":"application/sdp"},signal:AbortSignal.timeout(10000)});
    if(!r.ok)throw new Error("voice "+r.status);
    const answer=await r.text(); if(stale())return;
    await p.setRemoteDescription({type:"answer",sdp:answer}); if(stale()||v!==visit||held)return;
    const kept=p;
    kept.onconnectionstatechange=()=>{if(pc!==kept)return; if(["failed","disconnected","closed"].includes(kept.connectionState))disconnect(); else show();};
    if(!m.getTracks().some(t=>t.readyState==="live"))return;
    pc=kept; mic=m; live=v; p=null; m=null;
  }catch(e){}
  finally{
    // Anything not handed over (stopped, failed or superseded) is released now.
    try{p&&p.close();}catch{} if(m)m.getTracks().forEach(t=>t.stop());
    if(connecting===my){connecting=0;pending=null;} show();
  }
}
function disconnect(){gen++; connecting=0; live=0; if(pending){pending.close();pending=null;} try{pc&&pc.close();}catch{} pc=null; if(mic){mic.getTracks().forEach(t=>t.stop());mic=null;} show();}
async function tick(){
  try{const s=await post({op:"state",since:1e12,live:up()?live:0}); lastOk=Date.now(); on=s.on;
    // A new visit (stopped and started between polls) gets a fresh session,
    // so nothing from the last patient carries over.
    if(s.visit!==visit){visit=s.visit; if((pc||connecting)&&live!==visit)disconnect();}
    // After a local Stop the mic stays off until Start is pressed here or a
    // different visit begins (someone started the next patient).
    if(held&&heldVisit!==-1&&on&&s.visit!==heldVisit){held=false;heldVisit=0;}
    if(on&&!held&&!pc)connect(); if((!on||held)&&(pc||connecting))disconnect();}
  catch{}
  if((pc||connecting)&&Date.now()-lastOk>STALE_MS){on=false;disconnect();}
  show(); setTimeout(tick,1500);
}
// A watchdog apart from the poll, in case a request never settles.
setInterval(()=>{if((pc||connecting)&&lastOk&&Date.now()-lastOk>STALE_MS){on=false;disconnect();}},2000);
$("enable").onclick=async()=>{try{const m=await navigator.mediaDevices.getUserMedia({audio:true});m.getTracks().forEach(t=>t.stop());}catch{$("micNote").hidden=false;return;} $("micNote").hidden=true; $("voice").play().catch(()=>{}); $("ready").hidden=true; $("panel").hidden=false; if(!polling){polling=true;tick();}};
$("start").onclick=()=>{held=false;heldVisit=0;sendStart().catch(()=>{});};
// Stop means "off now", whatever visit is running: it names no visit. It is
// retried only when no answer came back, for STOP_RETRY_MS after the press.
// The room stays off here until Start is pressed here or a later visit begins.
$("stop").onclick=()=>{held=true;heldVisit=-1;disconnect();sendStop((r)=>{if(held)heldVisit=r.visit||0;},()=>{if(held&&heldVisit===-1)heldVisit=visit;});};
let heldVisit=0;
</script></body></html>`;
}

export function scribePageHtml(room: string, api: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Interpreter - ${room}</title><style>${STYLE}</style></head>
<body><main>
<h1>Azul Interpreter, scribe view</h1><p class="room">Room: ${room}</p>
<div class="status off" id="status">Connecting...</div>
<button class="go" id="start">Start interpreter</button><button class="stop" id="stop">Stop</button><button class="quiet" id="copy">Copy transcript</button>
<div id="lines"></div>
<p class="note">Grey is what was heard, white is the interpretation. The words are not saved: they clear 15 minutes after the interpreter is stopped. Need a person? Add OCS to your Teams meeting as usual; the interpreter keeps going.</p>
</main>
<script>
const API=${JSON.stringify(api)};
const post=(b)=>fetch(API,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b),signal:AbortSignal.timeout(5000)}).then(r=>r.ok?r.json():Promise.reject(r.status));
const STOP_RETRY_MS=20000;
// Start and Stop from this page go out one at a time, in the order pressed,
// so a Stop can't overtake the Start before it. Pressing Start cancels any
// Stop still retrying.
let chain=Promise.resolve(), stopTry=0;
const inOrder=(b)=>(chain=chain.catch(()=>{}).then(()=>post(b)));
function sendStart(){stopTry++;return inOrder({op:"start"});}
function sendStop(done,gaveUp){const my=++stopTry,at=Date.now();const go=()=>{if(my!==stopTry)return;inOrder({op:"stop"}).then(done).catch(()=>{if(my!==stopTry)return;if(Date.now()-at<STOP_RETRY_MS)setTimeout(go,2000);else gaveUp();});};go();}
const $=(id)=>document.getElementById(id); let since=0, visit=null, lastOk=Date.now(), stopping=false, stopFailed=false;
const LOST_MS=30000;
function clearLines(){$("lines").textContent="";since=0;visit=null;}
// The server names the visit its words belong to (0 = none kept). When that
// changes (a new patient, or the words expired) the page clears.
async function tick(){try{const s=await post({op:"state",since}); lastOk=Date.now();
  const st=$("status");
  if(!s.on)stopFailed=false;
  st.textContent=stopping?"Stopping... (not confirmed yet)":stopFailed?"Stop didn't go through. Press Stop again":!s.on?"Interpreter off":s.room==="live"?"Interpreter ON":s.room==="waiting"?"Starting... (room computer connecting)":"Room computer not open";
  st.className="status "+(s.on&&s.room==="live"&&!stopping?"on":"off");
  // On a change, clear and read the new visit from its start on the next poll.
  if(s.visit!==visit){$("lines").textContent="";since=0;visit=s.visit;s.lines=[];}
  for(const l of s.lines){if(l.seq<=since)continue;const d=document.createElement("div");d.className=l.kind;d.textContent=l.text;$("lines").appendChild(d);since=l.seq;}
  // Show no more than the server keeps.
  while($("lines").children.length>${EXAM_ROOM_MAX_LINES})$("lines").firstChild.remove();
  if(s.lines.length)$("lines").scrollTop=$("lines").scrollHeight;
 }catch{}
 // Out of touch with the server for LOST_MS: the words come off this screen.
 if(Date.now()-lastOk>LOST_MS){if(visit!==null)clearLines();const st=$("status");st.textContent="Not connected: the room may still be on";st.className="status off";}
 setTimeout(tick,1500);}
$("start").onclick=()=>{stopping=false;stopFailed=false;sendStart().catch(()=>{});};
// Stop means "off now", whatever visit is running: it names no visit, and is
// retried only when no answer came back, for STOP_RETRY_MS after the press.
$("stop").onclick=()=>{stopping=true;sendStop(()=>{stopping=false;},()=>{stopping=false;stopFailed=true;});};
$("copy").onclick=()=>navigator.clipboard.writeText([...$("lines").children].map(d=>(d.className==="heard"?"HEARD: ":"INTERPRETER: ")+d.textContent).join("\\n")).catch(()=>{});
tick();
</script></body></html>`;
}
