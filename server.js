// Gore Simulator Sandbox — multiplayer server (Node.js)
// Serves the game (public/index.html) and relays play over WebSocket at /ws.
// Rooms by code; a shared public world called MUNDO. The server keeps what was built,
// spawned and destroyed so anyone who arrives later sees the same world.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const TICK = 100;            // ms between position updates
const MAX_ROOM = 100;        // players per room (the creator picks 2..100)
const NEAR = 1600;           // m: in big rooms each player only gets players this close (planes always)
const PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;

// ---------------------------------------------------------------- static files + health
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/rooms') {
    const list = [];
    for (const r of rooms.values()) {
      if (r.priv || (!r.members.size && r.code !== 'MUNDO')) continue;
      let map = r.map || ''; for (const c of r.members.values()) if (c.st && typeof c.st.m === 'string') { map = c.st.m; break; }
      r.map = map;
      list.push({ code: r.code, name: r.code === 'MUNDO' ? 'Mundo público' : (r.name || 'Partida ' + r.code), players: r.members.size, max: r.max, map, lock: !!r.pw, rules: r.rules, age: Math.round((Date.now() - r.born) / 60000) });
    }
    list.sort((a, b) => (b.code === 'MUNDO') - (a.code === 'MUNDO') || b.players - a.players);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ rooms: list.slice(0, 100), players: clients.size })); return;
  }
  if (url === '/gss.json') { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify({ ws: true, rooms: rooms.size, players: clients.size })); return; }
  if (url !== '/' && url !== '/index.html') { res.writeHead(404); res.end('No encontrado'); return; }
  const file = path.join(PUBLIC, 'index.html');
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('No encontrado'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }); res.end(data);
  });
});

// ---------------------------------------------------------------- rooms
const rooms = new Map();   // code -> room
const clients = new Set();
let nextId = 1;
function getRoom(code, create) {
  let r = rooms.get(code);
  if (!r && create) { r = { code, members: new Map(), pieces: new Map(), spawns: new Map(), misc: new Map(), empty: 0, born: Date.now(), name: '', priv: false, map: '', max: MAX_ROOM, pw: '', rules: {} }; rooms.set(code, r); }
  return r;
}
// remember the lasting parts of the world
function record(r, m) {
  const k = m.k;
  if (k === 'bpl' && Array.isArray(m.L)) { for (const q of m.L.slice(0, 80)) if (Array.isArray(q) && typeof q[0] === 'string') r.pieces.set(q[0], q); }
  else if (k === 'bd' && typeof m.uid === 'string') r.pieces.delete(m.uid);
  else if ((k === 'spawnN' || k === 'spawnO' || k === 'spawnV' || k === 'spawnT') && typeof m.uid === 'string') r.spawns.set(m.uid, m);
  else if (k === 'odel' && typeof m.uid === 'string') { r.spawns.delete(m.uid); for (const p of ['frz', 'osc', 'smv']) r.misc.delete(p + m.uid); }
  else if (k === 'vboom' && typeof m.uid === 'string') { r.spawns.delete(m.uid); r.misc.set('vboom' + m.uid, m); }
  else if (k === 'bomb' && typeof m.id === 'string') r.misc.set('bomb' + m.id, m);
  else if ((k === 'bdel') && typeof m.id === 'string') r.misc.delete('bomb' + m.id);
  else if (k === 'xb' && typeof m.bid === 'string') r.misc.delete('bomb' + m.bid);
  else if ((k === 'ramp' || k === 'frz' || k === 'osc' || k === 'smv') && typeof m.uid === 'string') r.misc.set(k + m.uid, m);
  if (r.pieces.size > 3000) r.pieces.delete(r.pieces.keys().next().value);
  if (r.spawns.size > 600) r.spawns.delete(r.spawns.keys().next().value);
  if (r.misc.size > 1500) r.misc.delete(r.misc.keys().next().value);
}
function history(r) {
  const out = [];
  const P = [...r.pieces.values()]; for (let i = 0; i < P.length; i += 40) out.push({ k: 'bpl', L: P.slice(i, i + 40), from: 'srv' });
  for (const m of r.spawns.values()) out.push(m);
  for (const m of r.misc.values()) out.push(m);
  return out;
}
const send = (ws, o) => { if (ws.readyState === 1) { try { ws.send(typeof o === 'string' ? o : JSON.stringify(o)); } catch (e) {} } };

// ---------------------------------------------------------------- sockets
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024, perMessageDeflate: { threshold: 1024 } });
wss.on('connection', (ws) => {
  const c = { ws, id: 'p' + nextId++, room: null, st: null, rate: 0, rateT: Date.now(), alive: true };
  clients.add(c);
  send(ws, { t: 'hello', id: c.id });
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', (buf) => {
    let d; try { d = JSON.parse(buf); } catch (e) { return; }
    if (!d || typeof d !== 'object') return;
    // flood guard
    const now = Date.now(); if (now - c.rateT > 1000) { c.rateT = now; c.rate = 0; } if (++c.rate > 120) return;
    if (d.t === 'join') {
      leave(c);
      const code = String(d.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
      if (code.length < 4) { send(ws, { t: 'nogame' }); return; }
      let r = rooms.get(code);
      if (d.mode === 'create' && r && r.members.size) { send(ws, { t: 'taken' }); return; }
      if (d.mode === 'join' && !r && code !== 'MUNDO') { send(ws, { t: 'nogame' }); return; }
      r = getRoom(code, true);
      const host = r.members.size === 0;
      if (host && code !== 'MUNDO' && d.mode === 'create') {
        r.name = String(d.name || '').replace(/[<>]/g, '').trim().slice(0, 24); r.priv = !!d.priv;
        r.max = Math.max(2, Math.min(MAX_ROOM, Math.round(+d.max) || 16)); r.pw = String(d.pw || '').slice(0, 20);
        const R = d.rules && typeof d.rules === 'object' ? d.rules : {}; r.rules = { pvp: R.pvp !== false, veh: R.veh !== false, build: R.build !== false };
        if (typeof d.map === 'string') r.map = d.map.slice(0, 20);
      } else if (r.pw && String(d.pw || '') !== r.pw) { send(ws, { t: 'badpw', room: code }); return; }
      if (r.members.size >= r.max) { send(ws, { t: 'full' }); return; }
      r.members.set(c.id, c); c.room = r; r.empty = 0;
      send(ws, { t: 'joined', room: code, host, n: r.members.size, rules: r.rules, name: r.name, max: r.max, map: r.map, now: Date.now() });
      const h = history(r); for (let i = 0; i < h.length; i += 60) send(ws, { t: 'hist', list: h.slice(i, i + 60) });
    } else if (d.t === 's' && c.room && d.st && typeof d.st === 'object') {
      c.st = d.st;
    } else if (d.t === 'm' && c.room && d.m && typeof d.m === 'object' && typeof d.m.k === 'string') {
      d.m.from = c.id;
      record(c.room, d.m);
      const out = JSON.stringify({ t: 'm', m: d.m });
      for (const o of c.room.members.values()) if (o !== c) send(o.ws, out);
    } else if (d.t === 'rq' && c.room) {
      const h = history(c.room); for (let i = 0; i < h.length; i += 60) send(ws, { t: 'hist', list: h.slice(i, i + 60) });
    } else if (d.t === 'leave') leave(c);
  });
  ws.on('close', () => { leave(c); clients.delete(c); });
});
function leave(c) {
  const r = c.room; if (!r) return;
  r.members.delete(c.id); c.room = null; c.st = null;
  const out = JSON.stringify({ t: 'gone', id: c.id });
  for (const o of r.members.values()) send(o.ws, out);
}

// ---------------------------------------------------------------- position updates
setInterval(() => {
  for (const [code, r] of rooms) {
    if (!r.members.size) { if (++r.empty > 10 * 60 * 1000 / TICK && code !== 'MUNDO') rooms.delete(code); continue; }
    const list = []; for (const c of r.members.values()) if (c.st) list.push({ id: c.id, st: c.st });
    if (r.members.size <= 24) {
      const all = JSON.stringify({ t: 'all', list });
      for (const c of r.members.values()) send(c.ws, all);
    } else {
      // big rooms: each player gets the players near them, plus everyone flying
      for (const c of r.members.values()) {
        const me = c.st && Array.isArray(c.st.p) ? c.st.p : null;
        const near = me ? list.filter((x) => { const p = x.st.p; if (!Array.isArray(p) || x.st.m !== c.st.m) return false; if (x.st.k === 'jet' || x.st.k === 'avion' || x.st.k === 'ufo' || x.st.k === 'heli') return true; const dx = p[0] - me[0], dz = p[2] - me[2]; return dx * dx + dz * dz < NEAR * NEAR; }) : list;
        send(c.ws, { t: 'all', list: near });
      }
    }
  }
}, TICK);
// drop dead connections
setInterval(() => { for (const c of clients) { if (!c.alive) { try { c.ws.terminate(); } catch (e) {} continue; } c.alive = false; try { c.ws.ping(); } catch (e) {} } }, 15000);

getRoom('MUNDO', true);
server.listen(PORT, () => console.log('Gore Simulator Sandbox: servidor en el puerto ' + PORT));
