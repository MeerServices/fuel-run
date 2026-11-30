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
  No extra packages needed (Node.js 16 or newer).
*/
const dgram = require('dgram'), http = require('http'), https = require('https'), crypto = require('crypto'),
      fs = require('fs'), path = require('path'), os = require('os');

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const UDP_PORT = +arg('udp', 6001), WEB_PORT = +arg('port', 6002), LED_PORT = +arg('led', 6002);
const SITE = process.env.FUELRUN_SITE || 'https://meerservices.github.io/fuel-run/';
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
  sock.setNoDelay(true); clients.add(sock);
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
let ledLog = 0;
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
  for (const a of addrs) udp.send(text, LED_PORT, a, err => { if (err) console.log('[led] ' + a + ': ' + err.message); });
  if (msg.eText !== undefined || Date.now() - ledLog > 3000) { ledLog = Date.now(); console.log(`[led] -> ${[...addrs].join(', ')}:${LED_PORT} ${JSON.stringify(msg)}`); }
}

/* ---------- UDP from the controller ---------- */
const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
udp.on('message', (msg, from) => {
  const text = msg.toString('utf8').trim();
  let ok = true; try { JSON.parse(text); } catch (e) { ok = false; }
  if (!ok) { console.log(`[udp] ignored (not JSON) from ${from.address}: ${text.slice(0, 80)}`); return; }
  try { const j = JSON.parse(text); if (+j.deviceNumber > 0) devAddr.set(+j.deviceNumber, from.address); if (j.type === 'gyro') { broadcast(text); return; } } catch (e) {}
  if (text !== last) console.log(`[udp] ${from.address}: ${text}`);
  last = text;
  broadcast(text);
});
udp.on('error', e => { console.error('[udp] ' + e.message + (e.code === 'EADDRINUSE' ? ' (port ' + UDP_PORT + ' is already in use, is the bridge already running?)' : '')); });
udp.bind(UDP_PORT, '0.0.0.0', () => { try { udp.setBroadcast(true); } catch (e) {} console.log(`[udp] listening on port ${UDP_PORT}`); });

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
