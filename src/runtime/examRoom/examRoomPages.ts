/**
 * The two pages of the exam room interpreter (examRoomInterpreter.ts). Plain
 * HTML and a little script, no build step: the room page runs all day on the
 * exam room's Windows computer (or an iPad); the scribe page on the scribe's.
 * `room` is a validated room name and `api` a path of the same characters, so
 * neither needs escaping beyond what is done here.
 */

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
<p class="note">Needed once each time this page is opened, so it can use the microphone and speaker.</p></div>
<div id="panel" hidden>
<div class="status off" id="status">Interpreter off</div>
<button class="go" id="start">Start interpreter</button><button class="stop" id="stop">Stop</button>
<p class="note">Your scribe can also start and stop it. Speak normally; it interprets any language to and from English.</p>
</div>
</main>
<audio id="voice" autoplay></audio>
<script>
const API=${JSON.stringify(api)};
const post=(b)=>fetch(API,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}).then(r=>r.ok?r.json():Promise.reject(r.status));
let pc=null, mic=null, connecting=false, on=false;
const $=(id)=>document.getElementById(id);
function show(){const s=$("status");s.textContent=pc?"Interpreter ON":(on?"Interpreter starting...":"Interpreter off");s.className="status "+(pc||on?"on":"off");}
async function connect(){
  if(pc||connecting)return; connecting=true;
  try{
    const s=await post({op:"session"});
    const p=new RTCPeerConnection();
    p.ontrack=(e)=>{$("voice").srcObject=e.streams[0];};
    mic=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    mic.getTracks().forEach(t=>p.addTrack(t,mic));
    const dc=p.createDataChannel("oai-events");
    dc.onmessage=(m)=>{let e;try{e=JSON.parse(m.data);}catch{return;}
      if(e.type==="conversation.item.input_audio_transcription.completed"&&e.transcript)post({op:"line",kind:"heard",text:e.transcript}).catch(()=>{});
      if((e.type==="response.output_audio_transcript.done"||e.type==="response.audio_transcript.done")&&e.transcript)post({op:"line",kind:"said",text:e.transcript}).catch(()=>{});};
    p.onconnectionstatechange=()=>{if(["failed","disconnected","closed"].includes(p.connectionState))disconnect();};
    const offer=await p.createOffer(); await p.setLocalDescription(offer);
    const r=await fetch("https://api.openai.com/v1/realtime/calls?model="+encodeURIComponent(s.model),{method:"POST",body:offer.sdp,headers:{Authorization:"Bearer "+s.key,"Content-Type":"application/sdp"}});
    if(!r.ok)throw new Error("voice "+r.status);
    await p.setRemoteDescription({type:"answer",sdp:await r.text()});
    pc=p;
  }catch(e){disconnect();}
  finally{connecting=false;show();}
}
function disconnect(){try{pc&&pc.close();}catch{} pc=null; if(mic){mic.getTracks().forEach(t=>t.stop());mic=null;} show();}
async function tick(){try{const s=await post({op:"state",since:1e12});on=s.on;if(on&&!pc)connect();if(!on&&pc)disconnect();show();}catch{} setTimeout(tick,1500);}
$("enable").onclick=async()=>{try{const m=await navigator.mediaDevices.getUserMedia({audio:true});m.getTracks().forEach(t=>t.stop());}catch{} $("voice").play().catch(()=>{}); $("ready").hidden=true; $("panel").hidden=false; tick();};
$("start").onclick=()=>post({op:"start"}).then(tick).catch(()=>{});
$("stop").onclick=()=>post({op:"stop"}).then(()=>{on=false;disconnect();}).catch(()=>{});
</script></body></html>`;
}

export function scribePageHtml(room: string, api: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Interpreter - ${room}</title><style>${STYLE}</style></head>
<body><main>
<h1>Azul Interpreter, scribe view</h1><p class="room">Room: ${room}</p>
<div class="status off" id="status">Interpreter off</div>
<button class="go" id="start">Start interpreter</button><button class="stop" id="stop">Stop</button><button class="quiet" id="copy">Copy transcript</button>
<div id="lines"></div>
<p class="note">Grey is what was heard, white is the interpretation. The words are not saved: they clear 15 minutes after the interpreter is stopped. Need a person? Add OCS to your Teams meeting as usual; the interpreter keeps going.</p>
</main>
<script>
const API=${JSON.stringify(api)};
const post=(b)=>fetch(API,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}).then(r=>r.ok?r.json():Promise.reject(r.status));
const $=(id)=>document.getElementById(id); let since=0, wasOn=false;
async function tick(){try{const s=await post({op:"state",since});
  const st=$("status"); st.textContent=s.on?"Interpreter ON":"Interpreter off"; st.className="status "+(s.on?"on":"off");
  if(s.on&&!wasOn){$("lines").textContent="";since=0;} wasOn=s.on;
  for(const l of s.lines){const d=document.createElement("div");d.className=l.kind;d.textContent=l.text;$("lines").appendChild(d);since=Math.max(since,l.seq);}
  if(s.lines.length)$("lines").scrollTop=$("lines").scrollHeight;
 }catch{} setTimeout(tick,1500);}
$("start").onclick=()=>post({op:"start"}).catch(()=>{});
$("stop").onclick=()=>post({op:"stop"}).catch(()=>{});
$("copy").onclick=()=>navigator.clipboard.writeText([...$("lines").children].map(d=>(d.className==="heard"?"HEARD: ":"INTERPRETER: ")+d.textContent).join("\\n")).catch(()=>{});
tick();
</script></body></html>`;
}
