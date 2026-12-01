#!/usr/bin/env node
/*
  Fuel Run controller bridge
  --------------------------
  A browser cannot listen on UDP. This small program does it for the game:
  it listens for the controller on UDP port 6001 and passes every message on
  to the game over a WebSocket. It also serves the game itself, so you can
  open it on this computer or on any phone or tablet in the same network:

      http://localhost:6002            (on this computer)
      http://<ip-of-this-computer>:6002 (on another device)

  Start:   node fuel-run-bridge.js
  Button lights, light strip and paper screen: the game asks the bridge; the bridge sends that
  to the controller on UDP port 6002 (the address it last heard the controller from).
  Options: --udp 6001   UDP port of the controller
           --led 6002   UDP port the controller listens on for the button lights
           --port 6002  web + WebSocket port for the game
           --no-open    do not open the game in the browser automatically
           --log all    what to show in this window: all | in | out | none
  Monitor: http://localhost:6002/monitor shows two panes side by side:
           6001 IN  (controller -> game) and 6002 UIT (game -> controller)
  No extra packages needed (Node.js 16 or newer).
*/
const dgram = require('dgram'), http = require('http'), https = require('https'), crypto = require('crypto'),
      fs = require('fs'), path = require('path'), os = require('os');

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const UDP_PORT = +arg('udp', 6001), WEB_PORT = +arg('port', 6002), LED_PORT = +arg('led', 6002);
const SITE = process.env.FUELRUN_SITE || 'https://meerservices.github.io/fuel-run/';
const LOG = String(arg('log', 'all')).toLowerCase();

/* ---------- split logging: 6001 IN (controller -> game) and 6002 UIT (game -> controller) ---------- */
const tty = process.stdout.isTTY, col = (c, t) => tty ? `\x1b[${c}m${t}\x1b[0m` : t;
const hhmmss = () => new Date().toTimeString().slice(0, 8);
const monitors = new Set();
function mon(dir, addr, m) { if (!monitors.size) return; const f = wsFrame(JSON.stringify({ d: dir, t: Date.now(), a: addr, m })); for (const c of monitors) { try { c.write(f); } catch (e) { monitors.delete(c); } } }
function describeIn(j) {
  const d = '#' + (j.deviceNumber ?? '?');
  if (j.buttonNumber !== undefined) return `${d} knop ${j.buttonNumber} ${j.event || ''}`;
  if (j.joystickType !== undefined) return `${d} joystick ${j.joystickType}  x ${(+j.xAxis || 0).toFixed(2)}  y ${(+j.yAxis || 0).toFixed(2)}`;
  if (j.xScreenPosition !== undefined) return `${d} touchpad ${['neer', 'sleep', 'los'][j.state] ?? j.state}  ${Math.round(j.xScreenPosition)}, ${Math.round(j.yScreenPosition)}`;
  if (j.type === 'gyro') return `${d} gyro`;
  return JSON.stringify(j).slice(0, 120);
}
function describeOut(m) {
  const d = '#' + (m.deviceNumber || []).join(',#'), parts = [];
  if (m.ledsOn) parts.push('lampjes aan ' + m.ledsOn.join(','));
  if (m.ledsOff) parts.push('lampjes uit ' + m.ledsOff.join(','));
  if (m.strips) parts.push(`strip ${m.strips.top.r},${m.strips.top.g},${m.strips.top.b}`);
  if (m.eText !== undefined) parts.push(`papierscherm "${m.eText}"`);
  return `${d} ${parts.join(' · ')}`;
}
const jsLast = {}; let tpDrag = 0; const outSeen = new Map();
function logIn(addr, j) {
  if (LOG !== 'all' && LOG !== 'in') return;
  if (j.type === 'gyro') return;                                     // 30 per second: only in the monitor page
  if (j.xScreenPosition !== undefined && +j.state === 1) { tpDrag++; return; }   // dragging: only start and end
  if (j.joystickType !== undefined) {                                // joysticks: at most 3 lines per second, and when let go
    const k = (j.deviceNumber || 0) + ':' + j.joystickType, z = Math.abs(+j.xAxis || 0) < .02 && Math.abs(+j.yAxis || 0) < .02, now = Date.now(), L = jsLast[k] || {};
    if (z ? L.z : now - (L.t || 0) < 330) return; jsLast[k] = { t: now, z };
  }
  let extra = ''; if (j.xScreenPosition !== undefined && +j.state === 2 && tpDrag) { extra = col(90, `  (${tpDrag}x gesleept)`); tpDrag = 0; }
  console.log(`${col(90, hhmmss())} ${col('1;32', '◀ 6001 IN ')} ${col(90, addr.padEnd(15))} ${describeIn(j)}${extra}`);
}
function logOut(addrs, m) {
  if (LOG !== 'all' && LOG !== 'out') return;
  const txt = describeOut(m), now = Date.now();
  if (now - (outSeen.get(txt) || 0) < 6000) { outSeen.set(txt, now); return; }   // skip blinking and the regular full refresh
  outSeen.set(txt, now); if (outSeen.size > 200) outSeen.clear();
  console.log(`${col(90, hhmmss())} ${col('1;36', '▶ 6002 UIT')} ${col(90, addrs.join(',').padEnd(15))} ${txt}`);
}
const clients = new Set();
let last = '';

/* ---------- WebSocket (server side, text frames only) ---------- */
function wsFrame(str) {
  const data = Buffer.from(str), n = data.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255])
    : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
  return Buffer.concat([head, data]);
}
function broadcast(str) { const f = wsFrame(str); for (const c of clients) { try { c.write(f); } catch (e) { clients.delete(c); } } }
function onUpgrade(req, sock) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  if ((req.url || '').startsWith('/monitor')) {   // the monitor page: only listens
    monitors.add(sock); const gone = () => monitors.delete(sock); sock.on('close', gone); sock.on('error', gone);
    sock.on('data', b => { if ((b[0] & 15) === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch (e) {} gone(); } });
    sock.write(wsFrame(JSON.stringify({ hello: 1, udp: UDP_PORT, led: LED_PORT, devices: Object.fromEntries(devAddr) }))); return;
  }
  clients.add(sock);
  console.log(`[game] connected (${clients.size} open)`);
  sock.write(wsFrame(JSON.stringify({ bridge: 'fuel-run', udp: UDP_PORT })));
  let pend = Buffer.alloc(0);
  sock.on('data', chunk => {  // read the game's frames: pings, close, and {"led":{...}} for the button lights
    pend = Buffer.concat([pend, chunk]);
    while (pend.length >= 2) {
      const op = pend[0] & 15, masked = pend[1] & 128; let n = pend[1] & 127, off = 2;
      if (n === 126) { if (pend.length < 4) return; n = pend.readUInt16BE(2); off = 4; }
      else if (n === 127) { if (pend.length < 10) return; n = Number(pend.readBigUInt64BE(2)); off = 10; }
      const mk = masked ? pend.slice(off, off + 4) : null; if (masked) off += 4;
      if (pend.length < off + n) return;
      const data = Buffer.from(pend.slice(off, off + n)); pend = pend.slice(off + n);
      if (mk) for (let i = 0; i < data.length; i++) data[i] ^= mk[i & 3];
      if (op === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch (e) {} clients.delete(sock); return; }
      if (op === 9) { try { sock.write(Buffer.from([0x8A, 0])); } catch (e) {} continue; }
      if (op === 1) { try { const j = JSON.parse(data.toString('utf8')); if (j && j.led) sendLed(j.led); } catch (e) {} }
    }
  });
  const bye = () => { if (clients.delete(sock)) console.log(`[game] disconnected (${clients.size} open)`); };
  sock.on('close', bye); sock.on('error', bye);
}

/* ---------- button lights: game -> controller (UDP port 6002 on the phone) ---------- */
const devAddr = new Map();   // deviceNumber -> IP address of that controller
function sendLed(o) {
  const ids = Array.isArray(o.deviceNumber) ? o.deviceNumber.map(Number).filter(n => n > 0 && n < 100) : [];
  const msg = {}; msg.deviceNumber = ids.length ? ids : [1];
  for (const k of ['ledsOn', 'ledsOff']) if (Array.isArray(o[k])) msg[k] = o[k].map(Number).filter(n => n >= 0 && n < 32);
  const rgb = c => c && typeof c === 'object' ? { r: Math.max(0, Math.min(255, c.r | 0)), g: Math.max(0, Math.min(255, c.g | 0)), b: Math.max(0, Math.min(255, c.b | 0)) } : { r: 0, g: 0, b: 0 };
  if (o.strips && typeof o.strips === 'object') msg.strips = { top: rgb(o.strips.top), side: rgb(o.strips.side) };   // light strip
  if (typeof o.eText === 'string') { msg.eText = o.eText.slice(0, 60); msg.eTextSize = Math.max(1, Math.min(8, o.eTextSize | 0 || 2)); msg.eTextFont = String(o.eTextFont || 'bungee').slice(0, 30); }  // paper screen
  if (!msg.ledsOn && !msg.ledsOff && !msg.strips && msg.eText === undefined) return;
  const text = Buffer.from(JSON.stringify(msg));
  const addrs = new Set(ids.map(i => devAddr.get(i)).filter(Boolean));
  if (!addrs.size) for (const a of devAddr.values()) addrs.add(a);
  if (!addrs.size) addrs.add('255.255.255.255');   // no controller seen yet: broadcast in the local network
  for (const a of addrs) udp.send(text, LED_PORT, a, err => { if (err) console.log(col(31, `▶ 6002 UIT ${a}: ${err.message}`)); });
  logOut([...addrs], msg); mon('out', [...addrs].join(','), msg);
}

/* ---------- UDP from the controller ---------- */
const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
udp.on('message', (msg, from) => {
  const text = msg.toString('utf8').trim();
  let ok = true; try { JSON.parse(text); } catch (e) { ok = false; }
  if (!ok) { console.log(`[udp] ignored (not JSON) from ${from.address}: ${text.slice(0, 80)}`); return; }
  const j = JSON.parse(text); if (+j.deviceNumber > 0) devAddr.set(+j.deviceNumber, from.address);
  if (text !== last || j.type === 'gyro') { logIn(from.address, j); mon('in', from.address, j); }
  last = text;
  broadcast(text);
});
udp.on('error', e => { console.error('[udp] ' + e.message + (e.code === 'EADDRINUSE' ? ' (port ' + UDP_PORT + ' is already in use, is the bridge already running?)' : '')); });
udp.bind(UDP_PORT, '0.0.0.0', () => { try { udp.setBroadcast(true); } catch (e) {} console.log(`${col('1;32', '◀ 6001 IN ')} luistert naar de controller op UDP-poort ${UDP_PORT}`); console.log(`${col('1;36', '▶ 6002 UIT')} lampjes, strip en papierscherm naar de controller op UDP-poort ${LED_PORT}`); });


/* ---------- monitor page: 6001 IN and 6002 UIT side by side ---------- */
const MONITOR_HTML = `<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fuel Run monitor</title>
<style>
:root{--bg:#06070f;--pane:#0b0d22;--rim:#262a55;--ink:#e6e8ff;--dim:#8d93bd;--in:#36d17a;--out:#3fe0d0}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:13px/1.4 system-ui,sans-serif;height:100vh;display:flex;flex-direction:column}
header{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--rim)}h1{margin:0;font-size:15px;letter-spacing:.06em}
#st{color:var(--dim)}#st.ok{color:var(--in)}main{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px;min-height:0}
@media (max-width:760px){main{grid-template-columns:1fr;grid-template-rows:1fr 1fr}}
section{background:var(--pane);border:1px solid var(--rim);border-radius:10px;display:flex;flex-direction:column;min-height:0}
section>div.h{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;padding:8px 10px;border-bottom:1px solid var(--rim)}
h2{margin:0;font-size:13px;letter-spacing:.05em}.in h2{color:var(--in)}.out h2{color:var(--out)}.n{color:var(--dim);font-variant-numeric:tabular-nums}
label{color:var(--dim);font-size:12px;display:inline-flex;gap:4px;align-items:center}button{background:#141838;color:var(--ink);border:1px solid var(--rim);border-radius:6px;padding:4px 10px;font:inherit;cursor:pointer}
ol{list-style:none;margin:0;padding:6px 10px;overflow:auto;flex:1;font:12px/1.5 ui-monospace,Consolas,monospace}li{white-space:pre-wrap;word-break:break-all;border-bottom:1px solid #151938;padding:2px 0}
li .t{color:#5a6090}li .a{color:#6f76a8}li.b{color:#ffd84f}li.j{color:#c9cdf0}li.p{color:#ff8fc8}li.g{color:#7f86b8}
</style></head><body>
<header><h1>FUEL RUN · CONTROLLER MONITOR</h1><span id="st">verbinden…</span><span class="n" id="dev"></span><button id="pause">PAUZE</button></header>
<main>
<section class="in"><div class="h"><h2>◀ 6001 IN · controller → spel</h2><span class="n" id="nin">0/s</span>
<label><input type="checkbox" data-k="b" checked>knoppen</label><label><input type="checkbox" data-k="j" checked>joysticks</label><label><input type="checkbox" data-k="p" checked>touchpad</label><label><input type="checkbox" data-k="g">gyro</label><button data-clr="lin">WISSEN</button></div><ol id="lin"></ol></section>
<section class="out"><div class="h"><h2>▶ 6002 UIT · spel → controller</h2><span class="n" id="nout">0/s</span>
<label><input type="checkbox" data-k="l" checked>lampjes</label><label><input type="checkbox" data-k="s" checked>strip</label><label><input type="checkbox" data-k="e" checked>papierscherm</label><button data-clr="lout">WISSEN</button></div><ol id="lout"></ol></section>
</main>
<script>
const on=k=>document.querySelector('[data-k="'+k+'"]').checked;let paused=false,cin=0,cout=0;
document.getElementById('pause').onclick=e=>{paused=!paused;e.target.textContent=paused?'VERDER':'PAUZE';};
document.querySelectorAll('[data-clr]').forEach(b=>b.onclick=()=>document.getElementById(b.dataset.clr).textContent='');
setInterval(()=>{document.getElementById('nin').textContent=cin+'/s';document.getElementById('nout').textContent=cout+'/s';cin=cout=0;},1000);
const esc=t=>String(t).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
function kindIn(m){return m.buttonNumber!==undefined?'b':m.joystickType!==undefined?'j':m.xScreenPosition!==undefined?'p':m.type==='gyro'?'g':'b';}
function txtIn(m){const d='#'+(m.deviceNumber??'?');if(m.buttonNumber!==undefined)return d+' knop '+m.buttonNumber+' '+(m.event||'');
  if(m.joystickType!==undefined)return d+' joystick '+m.joystickType+'  x '+(+m.xAxis||0).toFixed(2)+'  y '+(+m.yAxis||0).toFixed(2);
  if(m.xScreenPosition!==undefined)return d+' touchpad '+(['neer','sleep','los'][m.state]??m.state)+'  '+Math.round(m.xScreenPosition)+', '+Math.round(m.yScreenPosition);
  if(m.type==='gyro'){const e=m.euler||{};return d+' gyro  pitch '+(+e.pitch||0).toFixed(0)+'  yaw '+(+e.yaw||0).toFixed(0)+'  roll '+(+e.roll||0).toFixed(0);}return JSON.stringify(m);}
function add(id,cls,t,a,text){const ol=document.getElementById(id),li=document.createElement('li');li.className=cls;
  li.innerHTML='<span class="t">'+new Date(t).toTimeString().slice(0,8)+'</span> <span class="a">'+esc(a)+'</span>  '+esc(text);ol.prepend(li);while(ol.childElementCount>400)ol.lastChild.remove();}
function connect(){const ws=new WebSocket('ws://'+location.host+'/monitor'),st=document.getElementById('st');
  ws.onopen=()=>{st.textContent='● verbonden met de bridge';st.className='ok';};
  ws.onclose=()=>{st.textContent='● geen verbinding, opnieuw proberen…';st.className='';setTimeout(connect,1500);};
  ws.onmessage=e=>{const o=JSON.parse(e.data);if(o.hello){document.getElementById('dev').textContent='IN-poort '+o.udp+' · UIT-poort '+o.led;return;}
    if(o.d==='in'){cin++;const k=kindIn(o.m);if(paused||!on(k))return;add('lin',k,o.t,o.a,txtIn(o.m));}
    else{cout++;const m=o.m,d='#'+(m.deviceNumber||[]).join(',#'),parts=[];if(m.ledsOn&&on('l'))parts.push('lampjes aan '+m.ledsOn.join(','));if(m.ledsOff&&on('l'))parts.push('lampjes uit '+m.ledsOff.join(','));
      if(m.strips&&on('s'))parts.push('strip '+m.strips.top.r+','+m.strips.top.g+','+m.strips.top.b);if(m.eText!==undefined&&on('e'))parts.push('papierscherm "'+m.eText+'"');
      if(paused||!parts.length)return;add('lout','',o.t,o.a,d+' '+parts.join(' · '));}};}
connect();
</script></body></html>`;

/* ---------- serve the game ---------- */
const cache = {};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.css': 'text/css' };
function fetchSite(p) {
  if (typeof fetch === 'function') {   // Node 18+: follows redirects, 10 s timeout
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 10000);
    return fetch(SITE + p + (p.endsWith('.html') ? '?t=' + Date.now() : ''), { signal: ctl.signal, cache: 'no-store' })
      .then(async r => { if (!r.ok) throw new Error('HTTP ' + r.status); return Buffer.from(await r.arrayBuffer()); })
      .finally(() => clearTimeout(t));
  }
  return new Promise((res, rej) => https.get(SITE + p, r => {
    if (r.statusCode !== 200) { rej(new Error('HTTP ' + r.statusCode)); r.resume(); return; }
    const ch = []; r.on('data', d => ch.push(d)); r.on('end', () => res(Buffer.concat(ch)));
  }).on('error', rej));
}
const web = http.createServer(async (req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
  if (!p) p = 'index.html';
  if (p === 'monitor') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(MONITOR_HTML); return; }
  if (p.includes('..')) { res.writeHead(400); res.end(); return; }
  const local = path.join(__dirname, p);
  try {
    let body;
    // 1. the newest online version  2. the last copy fetched  3. a copy next to this file (works without internet)
    try { cache[p] = await fetchSite(p); body = cache[p]; }
    catch (e) {
      if (cache[p]) body = cache[p];
      else if (fs.existsSync(local) && fs.statSync(local).isFile()) body = fs.readFileSync(local);
      else throw e;
      console.log(`[web] ${p}: online version not reachable (${e.message}), using ${cache[p] ? 'the last copy' : 'the local copy'}`);
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch (e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found: ' + p + ' (' + e.message + ')'); }
});
web.on('upgrade', onUpgrade);
web.listen(WEB_PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log(`[web] game:  http://localhost:${WEB_PORT}` + ips.map(ip => `   http://${ip}:${WEB_PORT}`).join(''));
  console.log(`[web] or connect the game to  ws://localhost:${WEB_PORT}  (CONFIG > Controller)`);
  console.log(`[web] monitor (6001 IN | 6002 UIT naast elkaar):  http://localhost:${WEB_PORT}/monitor`);
  if (!process.argv.includes('--no-open')) openBrowser(`http://localhost:${WEB_PORT}`);
});
web.on('error', e => {
  if (e.code === 'EADDRINUSE') {  // the bridge is probably already running: just open the game
    console.log(`[web] port ${WEB_PORT} is already in use (is the bridge already running?). Opening the game.`);
    openBrowser(`http://localhost:${WEB_PORT}`);
  } else console.error('[web] ' + e.message);
});
function openBrowser(url) {
  const { exec } = require('child_process');
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, err => { if (err) console.log(`[web] open ${url} in your browser`); else console.log(`[web] opened ${url} in your browser`); });
}
setInterval(() => broadcast('{"ping":1}'), 15000);
