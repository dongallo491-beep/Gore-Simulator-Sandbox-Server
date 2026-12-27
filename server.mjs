// Salitre online server: serves the game and keeps the shared worlds. Everything that arrives is untrusted.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url)), WEB = path.resolve(process.env.WEB_DIR || [path.join(HERE, 'web'), path.join(HERE, '../web')].find(d => fs.existsSync(d)) || 'web'), DATA = path.resolve(process.env.DATA_DIR || path.join(HERE, 'data')), PORT = +process.env.PORT || 10000, MAX = +process.env.MAX_PLAYERS || 24;
// Same ids as ONLINE in web/js/ui.js. day: minutes per day
const ROOMS = { 'on-caleta': { day: 24 }, 'on-pampa': { day: 30 }, 'on-polvorin': { day: 16 } };
const HP = [10, 250, 500, 1000, 2000], DROP = 600, NODE = 780, VEH = 600, now = () => Date.now() / 1000;
const TURN = t => t.endsWith('_t') ? Math.PI * 2 / 3 : ['pared', 'marco', 'ventana', 'media'].includes(t) ? Math.PI : Math.PI / 2;
fs.mkdirSync(DATA, { recursive: true });

// ---------- worlds
class Room {
  constructor(id) { this.id = id; this.C = new Map(); this.file = path.join(DATA, id + '.json'); this.P = new Map(); this.E = new Map(); this.V = new Map(); this.lost = new Map(); this.trees = new Set(); this.nodes = new Map(); this.W = new Map(); this.users = {}; this.tod = .33; this.dirty = false;
    try { const o = JSON.parse(fs.readFileSync(this.file, 'utf8')); for (const k of ['P', 'E', 'V', 'lost', 'nodes', 'W']) this[k] = new Map(o[k] || []); this.trees = new Set(o.trees || []); this.users = o.users || {}; this.tod = o.tod ?? .33; } catch (e) { if (e.code !== 'ENOENT') { console.error('could not read', this.file, e.message); try { fs.renameSync(this.file, this.file + '.bad'); } catch { } } } }
  save() { if (!this.dirty) return; this.dirty = false; const o = { v: 1, at: Date.now(), tod: this.tod, users: this.users, trees: [...this.trees] }; for (const k of ['P', 'E', 'V', 'lost', 'nodes', 'W']) o[k] = [...this[k]]; try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(o)); fs.renameSync(this.file + '.tmp', this.file); } catch (e) { console.error('could not save', this.id, e.message); this.dirty = true; } }
  tick(dt) { if (!this.C.size) return; const night = this.tod < .235 || this.tod > .765; this.tod = (this.tod + dt / (ROOMS[this.id].day * 60) * (night ? .47 / .32 : .53 / .68)) % 1; const t = now(); for (const [k, v] of this.nodes) if (v < t) this.nodes.delete(k); for (const [k, v] of this.lost) if (v < t) this.lost.delete(k); for (const [k, e] of this.E) if (e.till && e.till < t) this.E.delete(k); }
  // what a message changes in the stored world
  apply(from, k, d) { const E = this.E, id = key(d.id); this.dirty = true; switch (k) {
    case 'bld': if (Array.isArray(d) && okId(d[0]) && okId(d[1]) && d.slice(2, 8).every(Number.isFinite) && d.length === 9 && (this.P.has(d[0]) || this.P.size < 8000)) this.P.set(d[0], [d[0], d[1], d[2] | 0, ...d.slice(3, 8), String(d[8]).slice(0, 40)]); break;
    case 'upg': { const p = this.P.get(d.id), t = d.t | 0; if (p && HP[t]) { p[2] = t; p[7] = HP[t]; } break; } case 'brk': this.P.delete(d.id); break; case 'flp': { const p = this.P.get(d.id); if (p) p[6] += TURN(p[1]); break; }
    case 'ent': if (id && [d.x, d.y, d.z].every(Number.isFinite) && ['dep', 'door', 'corpse', 'drop', 'veh'].includes(d.kind) && (E.has(id) || E.size < 5000)) E.set(id, { ...d, till: d.kind === 'drop' || d.kind === 'corpse' ? now() + DROP : 0 }); break;
    case 'rem': E.delete(id); break; case 'bag': { const e = E.get(id); if (e && Array.isArray(d.s)) e.bag = d.s.slice(0, 48); break; } case 'door': { const e = E.get(id); if (e) e.open = !!d.open; break; } case 'on': { const e = E.get(id); if (e) e.on = !!d.on; break; }
    case 'vst': if (id && Array.isArray(d.s) && d.s.length === 8 && d.s.every(Number.isFinite)) { const e = E.get(id); if (e) { [e.x, e.y, e.z, e.r] = d.s; e.fuel = d.s[6]; e.hp = d.s[7]; } else if (this.V.has(id) || this.V.size < 200) this.V.set(id, { id, s: d.s, l: d.l ? 1 : 0 }); } break;
    case 'vhp': if (id && !(d.hp > 0)) { if (!E.delete(id) && this.lost.size < 200) { this.V.delete(id); this.lost.set(id, now() + VEH); } } break;
    case 'fel': if (Number.isInteger(d.i) && d.i >= 0 && d.i < 40000) this.trees.add(d.i); break; case 'min': if (Number.isInteger(d.i) && d.i >= 0 && d.i < 9000) this.nodes.set(d.i, now() + NODE); break;
    case 'wir': if (id && this.W.size < 2000) this.W.set(key(d.a) + ':' + d.ao, d); break; case 'cut': this.W.delete(key(d.a) + ':' + d.ao); break; } }
  // the whole world, for someone who just came in
  hello(c) { const s = (k, d) => c.send({ t: 'e', p: 'srv', d: { k, d } }), L = [...this.P.values()]; for (let i = 0; i < L.length; i += 22) s('pcs', { to: c.id, L: L.slice(i, i + 22) }); for (const e of this.E.values()) { const { till, ...o } = e; s('ent', o); } for (const v of this.V.values()) s('vst', v); s('vno', { to: c.id, L: [...this.lost.keys()].slice(0, 40) }); for (const w of this.W.values()) s('wir', w); const T = [...this.trees], N = [...this.nodes.keys()]; for (let i = 0; i === 0 || i < Math.max(T.length, N.length); i += 300) s('gon', { to: c.id, t: T.slice(i, i + 300), n: N.slice(i, i + 300), tod: this.tod }); }
  all(o, but) { const m = JSON.stringify(o); for (const c of this.C.values()) if (c !== but) c.raw(m); }
}
const okId = s => typeof s === 'string' && s.length > 0 && s.length <= 40, key = s => okId(s) ? s.replace(/@$/, '') : null;
const rooms = Object.fromEntries(Object.keys(ROOMS).map(id => [id, new Room(id)]));
const RELAY = new Set(['bld', 'upg', 'brk', 'flp', 'ent', 'rem', 'bag', 'door', 'on', 'shot', 'dmg', 'kill', 'arw', 'rok', 'chg', 'fel', 'min', 'pik', 'msg', 'cin', 'cac', 'cro', 'clv', 'cwp', 'vst', 'vhp', 'wir', 'cut', 'els']);

// ---------- players
const clients = new Set(), counts = () => Object.fromEntries(Object.values(rooms).map(r => [r.id, r.C.size]));
const tell = () => { const m = JSON.stringify({ t: 'counts', c: counts(), max: MAX }); for (const c of clients) c.raw(m); };
class Client {
  constructor(ws) { this.ws = ws; this.b = 150; this.at = now(); this.pres = {}; this.alive = true; clients.add(this); ws.on('message', (m, bin) => { try { if (!bin) this.get(m); } catch (e) { console.error('message', e.message); } }); ws.on('pong', () => this.alive = true); ws.on('error', () => { }); ws.on('close', () => { this.leave(); clients.delete(this); }); this.send({ t: 'counts', c: counts(), max: MAX }); }
  raw(m) { if (this.ws.readyState === 1 && this.ws.bufferedAmount < 4e6) this.ws.send(m); } send(o) { this.raw(JSON.stringify(o)); }
  get(m) { const t = now(); this.b = Math.min(150, this.b + (t - this.at) * 50); this.at = t; if (--this.b < 0) { if (this.b < -400) this.ws.close(4008, 'too many messages'); return; } const o = JSON.parse(m); if (!o || typeof o !== 'object') return; const R = this.room;
    if (o.t === 'ping') return this.send({ t: 'pong', n: +o.n || 0 });
    if (o.t === 'join') return this.join(o); if (!R) return;
    if (o.t === 'leave') return this.leave();
    if (o.t === 'pres' && o.d && typeof o.d === 'object' && m.length < 1500) { this.pres = o.d; this.new = true; return; }
    if (o.t === 'save' && o.d && typeof o.d === 'object' && m.length < 40000) { R.users[this.id] = { at: Date.now(), d: o.d }; R.dirty = true; return; }
    if (o.t !== 'ev' || !o.d || typeof o.d.k !== 'string') return; const { k } = o.d, d = o.d.d && typeof o.d.d === 'object' ? o.d.d : {}; if (k === 'hi') return R.hello(this); if (!RELAY.has(k)) return; R.apply(this.id, k, d); const e = { t: 'e', p: this.id, d: { k, d } }; if (okId(d.to)) R.C.get(d.to)?.send(e); else R.all(e, this); }
  join(o) { const R = Object.hasOwn(rooms, o.room) ? rooms[o.room] : null; if (!R || typeof o.token !== 'string' || o.token.length < 16 || o.token.length > 80) return this.send({ t: 'no', why: 'Unknown room' }); this.leave(); const id = 'u' + createHash('sha256').update(o.token).digest('hex').slice(0, 14), old = R.C.get(id); if (old) { old.leave(); old.ws.close(4001, 'opened elsewhere'); } if (R.C.size >= MAX) return this.send({ t: 'no', why: 'The room is full' }); this.id = id; this.room = R; this.pres = {}; const peers = [...R.C.values()].map(c => [c.id, c.pres]); R.C.set(id, this); this.send({ t: 'joined', room: R.id, me: id, peers, save: R.users[id]?.d || null, tod: R.tod }); R.all({ t: 'in', p: id }, this); tell(); }
  leave() { const R = this.room; if (!R) return; this.room = null; if (R.C.get(this.id) === this) { R.C.delete(this.id); R.all({ t: 'out', p: this.id }); } if (!R.C.size) R.save(); tell(); }
}

// ---------- web files
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json', webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', glb: 'model/gltf-binary', mp3: 'audio/mpeg', woff2: 'font/woff2' }, zip = new Map();
const srv = http.createServer((q, r) => { const u = decodeURIComponentSafe(q.url.split('?')[0]); if (u === '/health') { r.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return r.end(JSON.stringify({ salitre: 1, players: counts(), max: MAX })); }
  if (q.method !== 'GET' && q.method !== 'HEAD') { r.writeHead(405); return r.end(); } const f = path.join(WEB, u === '/' ? 'index.html' : u); if (!u || !f.startsWith(WEB + path.sep) || /[\\/]\.|(^|\/)(test\d?|icons)\.html$/.test(u)) { r.writeHead(404); return r.end('Not found'); }
  fs.stat(f, (e, st) => { if (e || !st.isFile()) { r.writeHead(404); return r.end('Not found'); } const ext = f.split('.').pop(), tag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`, h = { 'content-type': MIME[ext] || 'application/octet-stream', etag: tag, 'cache-control': ['html', 'js', 'css', 'json'].includes(ext) ? 'no-cache' : 'public, max-age=86400', 'x-content-type-options': 'nosniff' }; if (q.headers['if-none-match'] === tag) { r.writeHead(304, h); return r.end(); }
    if (['html', 'js', 'css', 'json', 'glb'].includes(ext) && /\bgzip\b/.test(q.headers['accept-encoding'] || '')) { const k = f + tag, go = b => { r.writeHead(200, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': b.length }); r.end(q.method === 'HEAD' ? undefined : b); }; if (zip.has(k)) return go(zip.get(k)); return fs.readFile(f, (e, b) => { if (e) { r.writeHead(500); return r.end(); } zlib.gzip(b, { level: 6 }, (e, z) => { if (e) { r.writeHead(500); return r.end(); } if (z.length < 6e5) zip.set(k, z); go(z); }); }); }
    r.writeHead(200, { ...h, 'content-length': st.size }); if (q.method === 'HEAD') return r.end(); fs.createReadStream(f).on('error', () => r.destroy()).pipe(r); }); });
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return ''; } }
const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: { threshold: 1024 } });
srv.on('upgrade', (q, s, h) => { if (q.url.split('?')[0] !== '/ws' || clients.size > 400) return s.destroy(); wss.handleUpgrade(q, s, h, ws => new Client(ws)); });

// ---------- clock: positions 15 times a second, world time each second, disk every 30 seconds
setInterval(() => { for (const R of Object.values(rooms)) { let u, n = 0; for (const c of R.C.values()) if (c.new) { c.new = false; (u ||= {})[c.id] = c.pres; n++; } if (n) R.all({ t: 'ps', u }); } }, 66);
let last = now(), beat = 0; setInterval(() => { const t = now(), dt = t - last; last = t; for (const R of Object.values(rooms)) R.tick(dt); if (++beat % 30) return; for (const R of Object.values(rooms)) { if (R.C.size) R.dirty = true; R.save(); } for (const c of clients) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; c.ws.ping(); } }, 1000);
const end = () => { for (const R of Object.values(rooms)) { R.dirty = true; R.save(); } process.exit(0); }; process.on('SIGTERM', end); process.on('SIGINT', end);
srv.listen(PORT, '0.0.0.0', () => console.log(`Salitre server on port ${PORT}, web ${WEB}, data ${DATA}`));
