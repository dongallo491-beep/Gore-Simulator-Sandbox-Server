// Corroded online server: serves the game and keeps the shared worlds. Everything that arrives is untrusted.
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url)), WEB = path.resolve(process.env.WEB_DIR || [path.join(HERE, 'web'), path.join(HERE, '../web')].find(d => fs.existsSync(d)) || 'web'), DATA = path.resolve(process.env.DATA_DIR || path.join(HERE, 'data')), PORT = +process.env.PORT || 10000, MAX = +process.env.MAX_PLAYERS || 24;
// the game travels in juego-*.tar.gz: unpack it here too, in case the build step of the host did not
for (const f of fs.readdirSync(HERE).filter(f => /^juego-\d+\.tar\.gz$/.test(f)).sort()) try { const m = path.join(HERE, '.' + f + '.ok'), t = String(fs.statSync(path.join(HERE, f)).mtimeMs); if (fs.existsSync(m) && fs.readFileSync(m, 'utf8') === t) continue; execFileSync('tar', ['-xzf', f], { cwd: HERE }); fs.writeFileSync(m, t); } catch (e) { console.error('could not unpack', f, e.message); }
// Same ids as ONLINE in web/js/ui.js. day: minutes per day
const ROOMS = { 'on-caleta': { day: 24 }, 'on-pampa': { day: 30 }, 'on-brasa': { day: 20 }, 'on-polvorin': { day: 16 } };
const HP = [10, 250, 500, 1000, 2000], DROP = 600, NODE = 780, VEH = 600, now = () => Date.now() / 1000;
const TURN = t => t.endsWith('_t') ? Math.PI * 2 / 3 : ['pared', 'marco', 'ventana', 'media'].includes(t) ? Math.PI : Math.PI / 2;
const WEAR = ['cabeza', 'torso', 'piernas', 'pies'], AWAY = 3 * 864e5; // a sleeper fades after three days away
fs.mkdirSync(DATA, { recursive: true });

// ---------- worlds
class Room {
  constructor(id, o) { this.id = id; this.day = o.day; this.max = o.max || MAX; this.def = o.made ? o : null; this.C = new Map(); this.file = path.join(DATA, id + '.json'); this.P = new Map(); this.E = new Map(); this.V = new Map(); this.lost = new Map(); this.trees = new Set(); this.nodes = new Map(); this.W = new Map(); this.users = {}; this.tod = .33; this.dirty = false;
    try { const o = JSON.parse(fs.readFileSync(this.file, 'utf8')); for (const k of ['P', 'E', 'V', 'lost', 'nodes', 'W']) this[k] = new Map(o[k] || []); this.trees = new Set(o.trees || []); this.users = o.users || {}; this.tod = o.tod ?? .33; } catch (e) { if (e.code !== 'ENOENT') { console.error('could not read', this.file, e.message); try { fs.renameSync(this.file, this.file + '.bad'); } catch { } } } }
  save() { if (!this.dirty) return; this.dirty = false; const o = { v: 1, at: Date.now(), tod: this.tod, users: this.users, trees: [...this.trees] }; for (const k of ['P', 'E', 'V', 'lost', 'nodes', 'W']) o[k] = [...this[k]]; try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(o)); fs.renameSync(this.file + '.tmp', this.file); } catch (e) { console.error('could not save', this.id, e.message); this.dirty = true; } }
  tick(dt) { if (!this.C.size) return; const night = this.tod < .235 || this.tod > .765; this.tod = (this.tod + dt / (this.day * 60) * (night ? .47 / .32 : .53 / .68)) % 1; const t = now(); for (const [k, v] of this.nodes) if (v < t) this.nodes.delete(k); for (const [k, v] of this.lost) if (v < t) this.lost.delete(k); for (const [k, e] of this.E) if (e.till && e.till < t) this.E.delete(k); }
  // what a message changes in the stored world
  apply(from, k, d) { const E = this.E, id = key(d.id); this.dirty = true; switch (k) {
    case 'bld': if (Array.isArray(d) && okId(d[0]) && okId(d[1]) && d.slice(2, 8).every(Number.isFinite) && d.length === 9 && (this.P.has(d[0]) || this.P.size < 8000)) this.P.set(d[0], [d[0], d[1], d[2] | 0, ...d.slice(3, 8), String(d[8]).slice(0, 40)]); break;
    case 'upg': { const p = this.P.get(d.id), t = d.t | 0; if (p && HP[t]) { p[2] = t; p[7] = HP[t]; } break; } case 'brk': this.P.delete(d.id); break; case 'flp': { const p = this.P.get(d.id); if (p) p[6] += TURN(p[1]); break; }
    case 'php': { const p = this.P.get(d.id); if (p && d.hp > 0) p[7] = Math.min(HP[p[2]] || 10, +d.hp); break; } case 'ehp': { const e = E.get(id); if (e && d.hp > 0) e.hp = Math.min(5000, +d.hp); break; }
    case 'ent': if (id && [d.x, d.y, d.z].every(Number.isFinite) && ['dep', 'door', 'corpse', 'drop', 'veh'].includes(d.kind) && (E.has(id) || E.size < 5000)) E.set(id, { ...d, till: d.kind === 'drop' || d.kind === 'corpse' ? now() + DROP : 0 }); break;
    case 'rem': E.delete(id); break; case 'bag': { const e = E.get(id); if (e && Array.isArray(d.s)) e.bag = d.s.slice(0, 48); break; } case 'door': { const e = E.get(id); if (e) e.open = !!d.open; break; } case 'on': { const e = E.get(id); if (e) e.on = !!d.on; break; }
    case 'vst': if (id && Array.isArray(d.s) && d.s.length === 8 && d.s.every(Number.isFinite)) { const e = E.get(id); if (e) { [e.x, e.y, e.z, e.r] = d.s; e.fuel = d.s[6]; e.hp = d.s[7]; } else if (this.V.has(id) || this.V.size < 200) this.V.set(id, { id, s: d.s, l: d.l ? 1 : 0 }); } break;
    case 'vhp': if (id && !(d.hp > 0)) { if (!E.delete(id) && this.lost.size < 200) { this.V.delete(id); this.lost.set(id, now() + VEH); } } break;
    case 'fel': if (Number.isInteger(d.i) && d.i >= 0 && d.i < 40000) this.trees.add(d.i); break; case 'min': if (Number.isInteger(d.i) && d.i >= 0 && d.i < 9000) this.nodes.set(d.i, now() + NODE); break;
    case 'wir': if (id && this.W.size < 2000) this.W.set(key(d.a) + ':' + d.ao, d); break; case 'cut': this.W.delete(key(d.a) + ':' + d.ao); break; } }
  // whoever is out of the server sleeps where they left: their things can be taken and they can be killed
  asleep(id) { const u = this.users[id], d = u?.d; return !this.C.has(id) && d && !d.dead && [d.x, d.y, d.z].every(Number.isFinite) && Date.now() - u.at < AWAY ? d : null; }
  body(id) { const d = this.asleep(id), L = (a, n) => Array.from({ length: n }, (_, i) => a?.[i] || null); return d && { id, name: clean(d.name, 18) || 'Drifter', x: d.x, y: d.y, z: d.z, yaw: d.yaw, hp: d.hp, bag: [...L(d.inv, 24), ...L(d.belt, 6), ...WEAR.map(k => d.wear?.[k] || null)] }; }
  search(id, s) { const d = this.asleep(id); if (!d) return; s = Array.from({ length: 34 }, (_, i) => s[i] && typeof s[i] === 'object' ? s[i] : null); d.inv = s.slice(0, 24); d.belt = s.slice(24, 30); d.wear = Object.fromEntries(WEAR.map((k, i) => [k, s[30 + i]]).filter(q => q[1])); d.tocado = 1; this.dirty = true; }
  wound(id, n, by) { const d = this.asleep(id); if (!d || this.def?.tag === 'Co-op') return; d.hp = (Number.isFinite(d.hp) ? Math.min(100, d.hp) : 60) - n; d.tocado = 1; d.por = clean(by.pres.n, 18); this.dirty = true; const s = (k, o) => this.all({ t: 'e', p: 'srv', d: { k, d: o } }); if (d.hp > 0) return s('slh', { id, hp: Math.ceil(d.hp) }); const B = this.body(id), bag = B.bag.filter(Boolean); d.dead = 1; d.inv = []; d.belt = []; d.wear = {}; s('slo', { id, dead: 1, by: by.id, n: d.por }); if (!bag.length) return; const e = { id: 'ez' + randomBytes(5).toString('hex'), kind: 'corpse', name: B.name + "'s bag", x: d.x, y: d.y, z: d.z, r: 0, own: '@' + id, bag, slots: Math.max(24, bag.length) }; this.E.set(e.id, { ...e, till: now() + DROP }); s('ent', e); }
  // the whole world, for someone who just came in
  hello(c) { const s = (k, d) => c.send({ t: 'e', p: 'srv', d: { k, d } }), L = [...this.P.values()]; for (let i = 0; i < L.length; i += 22) s('pcs', { to: c.id, L: L.slice(i, i + 22) }); for (const e of this.E.values()) { const { till, ...o } = e; s('ent', o); } let z = 0; for (const id in this.users) { const b = z < 60 && this.body(id); if (b) { z++; s('slp', b); } } for (const v of this.V.values()) s('vst', v); s('vno', { to: c.id, L: [...this.lost.keys()].slice(0, 40) }); for (const w of this.W.values()) s('wir', w); const T = [...this.trees], N = [...this.nodes.keys()]; for (let i = 0; i === 0 || i < Math.max(T.length, N.length); i += 300) s('gon', { to: c.id, t: T.slice(i, i + 300), n: N.slice(i, i + 300), tod: this.tod }); }
  all(o, but) { const m = JSON.stringify(o); for (const c of this.C.values()) if (c !== but) c.raw(m); }
}
const okId = s => typeof s === 'string' && s.length > 0 && s.length <= 40, key = s => okId(s) ? s.replace(/@$/, '') : null;
const rooms = Object.fromEntries(Object.keys(ROOMS).map(id => [id, new Room(id, ROOMS[id])]));

// ---------- servers made by players: their settings live in servers.json, their world in a file like the others
const SEEDS = new Set([1879, 4417, 2718, 3303, 9021, 6660]), TYPES = new Set(['PvP', 'Co-op']), DAYS = new Set([12, 20, 30, 45, 60]), PER = 2, TOTAL = 40, OLD = 14 * 864e5, MADEF = path.join(DATA, 'servers.json');
const clean = (s, n) => typeof s === 'string' ? s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, n).trim() : '';
const lock = (p, salt = randomBytes(12).toString('hex')) => ({ salt, hash: scryptSync(p, salt, 24, { N: 2048 }).toString('hex') }), opens = (d, p) => typeof p === 'string' && p.length <= 40 && timingSafeEqual(Buffer.from(lock(p, d.salt).hash), Buffer.from(d.hash));
const made = () => Object.values(rooms).filter(r => r.def), view = r => ({ id: r.id, name: r.def.name, tag: r.def.tag, seed: r.def.seed, rate: r.def.rate, day: r.day, max: r.max, lock: r.def.hash ? 1 : 0, own: r.def.own, by: r.def.by });
const keep = () => { try { fs.writeFileSync(MADEF + '.tmp', JSON.stringify(made().map(r => r.def))); fs.renameSync(MADEF + '.tmp', MADEF); } catch (e) { console.error('could not save the server list', e.message); } };
try { for (const d of JSON.parse(fs.readFileSync(MADEF, 'utf8'))) if (/^c-[0-9a-f]{12}$/.test(d.id) && Date.now() - d.used < OLD) rooms[d.id] = new Room(d.id, d); } catch (e) { if (e.code !== 'ENOENT') console.error('could not read the server list', e.message); }
const drop = R => { for (const c of [...R.C.values()]) { c.send({ t: 'gone' }); c.leave(); } delete rooms[R.id]; try { fs.unlinkSync(R.file); } catch { } keep(); list(); };
// wrong passwords per server, so nobody can try them all
const tries = new Map(), wrong = id => { const t = now(), L = (tries.get(id) || []).filter(q => t - q < 60); tries.set(id, L); return L; };
const RELAY = new Set(['php', 'ehp', 'bld', 'upg', 'brk', 'flp', 'ent', 'rem', 'bag', 'door', 'on', 'shot', 'dmg', 'kill', 'arw', 'rok', 'chg', 'fel', 'min', 'pik', 'msg', 'cin', 'cac', 'cro', 'clv', 'cwp', 'vst', 'vhp', 'wir', 'cut', 'els']);

// ---------- players
const uid = t => typeof t === 'string' && t.length >= 16 && t.length <= 80 ? 'u' + createHash('sha256').update(t).digest('hex').slice(0, 14) : null;
const clients = new Set(), counts = () => Object.fromEntries(Object.values(rooms).map(r => [r.id, r.C.size]));
const list = to => { const m = JSON.stringify({ t: 'list', L: made().map(view) }); if (to) to.raw(m); else for (const c of clients) c.raw(m); };
const tell = () => { const m = JSON.stringify({ t: 'counts', c: counts(), max: MAX }); for (const c of clients) c.raw(m); };
class Client {
  constructor(ws) { this.ws = ws; this.b = 150; this.at = now(); this.pres = {}; this.alive = true; clients.add(this); ws.on('message', (m, bin) => { try { bin ? this.voice(m) : this.get(m); } catch (e) { console.error('message', e.message); } }); ws.on('pong', () => this.alive = true); ws.on('error', () => { }); ws.on('close', () => { this.leave(); clients.delete(this); }); this.send({ t: 'counts', c: counts(), max: MAX }); list(this); }
  raw(m) { if (this.ws.readyState === 1 && this.ws.bufferedAmount < 4e6) this.ws.send(m); } send(o) { this.raw(JSON.stringify(o)); }
  // voice packets go only to players within earshot and are never stored
  voice(m) { const t = now(), R = this.room; this.vb = Math.min(20, (this.vb ?? 20) + (t - (this.vt || 0)) * 12); this.vt = t; if (--this.vb < 0 || !R || m.length < 20 || m.length > 1000 || this.pres.d) return; const { x, z } = this.pres; if (!Number.isFinite(x) || !Number.isFinite(z)) return; const id = Buffer.from(this.id), o = Buffer.concat([Buffer.from([id.length]), id, m]); for (const c of R.C.values()) if (c !== this && Math.hypot(c.pres.x - x, c.pres.z - z) < 60 && c.ws.readyState === 1 && c.ws.bufferedAmount < 2e5) c.ws.send(o, { binary: true, compress: false }); }
  get(m) { const t = now(); this.b = Math.min(150, this.b + (t - this.at) * 50); this.at = t; if (--this.b < 0) { if (this.b < -400) this.ws.close(4008, 'too many messages'); return; } const o = JSON.parse(m); if (!o || typeof o !== 'object') return; const R = this.room;
    if (o.t === 'ping') return this.send({ t: 'pong', n: +o.n || 0 });
    if (o.t === 'who') { const id = uid(o.token); if (id) { this.uid = id; this.send({ t: 'you', id }); } return; }
    if (o.t === 'new') return this.make(o.d); if (o.t === 'del') { const q = made().find(r => r.id === o.id); if (q && this.uid && q.def.own === this.uid) drop(q); return; }
    if (o.t === 'join') return this.join(o); if (!R) return;
    if (o.t === 'leave') return this.leave();
    if (o.t === 'pres' && o.d && typeof o.d === 'object' && m.length < 1500) { this.pres = o.d; this.new = true; return; }
    if (o.t === 'save' && o.d && typeof o.d === 'object' && m.length < 40000) { R.users[this.id] = { at: Date.now(), d: o.d }; R.dirty = true; return; }
    if (o.t !== 'ev' || !o.d || typeof o.d.k !== 'string') return; const { k } = o.d, d = o.d.d && typeof o.d.d === 'object' ? o.d.d : {}; if (k === 'hi') return R.hello(this); if (!RELAY.has(k)) return; const nearTo = (id, r) => { const q = R.asleep(id), p = this.pres; return q && Math.hypot(q.x - p.x, q.z - p.z) < r; };
    if (k === 'dmg' && okId(d.to) && !R.C.has(d.to)) { if (Number.isFinite(d.n) && d.n > 0 && !this.pres.d && nearTo(d.to, 320)) R.wound(d.to, Math.min(250, d.n), this); return; } if (k === 'bag' && /^zu[0-9a-f]{14}$/.test(d.id)) { const id = d.id.slice(1); if (!Array.isArray(d.s) || !nearTo(id, 12)) return; R.search(id, d.s); } R.apply(this.id, k, d); const e = { t: 'e', p: this.id, d: { k, d } }; if (okId(d.to)) R.C.get(d.to)?.send(e); else R.all(e, this); }
  // a new server, from what its owner chose; nothing is taken as it comes
  make(d) { const no = why => this.send({ t: 'made', why }); if (!this.uid || !d || typeof d !== 'object') return no('Could not create the server'); if (now() - (this.mk || 0) < 5) return no('Wait a few seconds and try again'); if (made().filter(r => r.def.own === this.uid).length >= PER) return no(`You can have ${PER} servers. Delete one first`); if (made().length >= TOTAL) return no('There is no room for more servers right now'); this.mk = now();
    const int = (v, a, b, k) => Number.isFinite(v) ? Math.max(a, Math.min(b, Math.round(v))) : k, by = clean(d.nick, 18) || 'Player' + (1000 + parseInt(this.uid.slice(1, 9), 16) % 9000), pass = typeof d.pass === 'string' ? d.pass.slice(0, 40) : '', D = { made: 1, id: 'c-' + randomBytes(6).toString('hex'), name: clean(d.name, 28) || by + "'s Server", tag: TYPES.has(d.tag) ? d.tag : 'PvP', seed: SEEDS.has(d.seed) ? d.seed : 1879, rate: int(d.rate, 1, 5, 2), day: DAYS.has(d.day) ? d.day : 30, max: int(d.max, 2, 32, 16), own: this.uid, by, used: Date.now(), ok: [], ...(pass ? lock(pass) : {}) };
    rooms[D.id] = new Room(D.id, D); keep(); list(); tell(); this.send({ t: 'made', id: D.id }); }
  join(o) { const R = Object.hasOwn(rooms, o.room) ? rooms[o.room] : null, id = uid(o.token); if (!R || !id) return this.send({ t: 'no', why: R ? 'Unknown player' : 'That server no longer exists' }); const F = R.def;
    if (F?.hash && F.own !== id && !F.ok.includes(id)) { const W = wrong(R.id); if (W.length >= 20) return this.send({ t: 'no', k: 'pass', why: 'Too many wrong passwords. Wait a minute' }); if (!o.pass) return this.send({ t: 'no', k: 'pass', why: 'This server has a password' }); if (!opens(F, o.pass)) { W.push(now()); return this.send({ t: 'no', k: 'pass', why: 'Wrong password' }); } F.ok.push(id); if (F.ok.length > 300) F.ok.shift(); keep(); }
    this.leave(); const old = R.C.get(id); if (old) { old.leave(); old.ws.close(4001, 'opened elsewhere'); } if (R.C.size >= R.max) return this.send({ t: 'no', why: 'The server is full' }); this.id = id; this.room = R; this.pres = {}; const peers = [...R.C.values()].map(c => [c.id, c.pres]); R.C.set(id, this); R.all({ t: 'e', p: 'srv', d: { k: 'slo', d: { id } } }, this); this.send({ t: 'joined', room: R.id, me: id, peers, save: R.users[id]?.d || null, tod: R.tod }); R.all({ t: 'in', p: id }, this); tell(); }
  leave() { const R = this.room; if (!R) return; this.room = null; if (R.C.get(this.id) === this) { R.C.delete(this.id); R.all({ t: 'out', p: this.id }); const p = this.pres, q = R.users[this.id]?.d; if (q) { if (p.d) q.dead = 1; else if (!q.dead && [p.x, p.y, p.z].every(Number.isFinite)) { q.x = p.x; q.y = p.y; q.z = p.z; } } const b = R.body(this.id); if (b) R.all({ t: 'e', p: 'srv', d: { k: 'slp', d: b } }); } if (!R.C.size && rooms[R.id] === R) { if (R.def) { R.def.used = Date.now(); keep(); } R.save(); } tell(); }
}

// best players over all rooms; scores come from the clients, so only sane values count
let topAt = 0, topC = '{}'; const top = () => { if (now() - topAt < 10) return topC; topAt = now(); const M = new Map(); for (const R of Object.values(rooms)) for (const [id, u] of Object.entries(R.users)) { const st = u.d?.st; if (!st || typeof st !== 'object') continue; const m = M.get(id) || { n: 'Drifter', kills: 0, wood: 0, ore: 0, at: 0 }; if (u.at >= m.at && typeof u.d.name === 'string') { m.n = u.d.name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 18) || 'Drifter'; m.at = u.at; } for (const k of ['kills', 'wood', 'ore']) if (Number.isFinite(st[k]) && st[k] > 0 && st[k] < 1e9) m[k] += Math.floor(st[k]); M.set(id, m); } const L = [...M.values()]; return topC = JSON.stringify(Object.fromEntries(['kills', 'wood', 'ore'].map(k => [k, L.filter(m => m[k]).sort((a, b) => b[k] - a[k]).slice(0, 100).map(m => ({ n: m.n, v: m[k] }))]))); };

// ---------- web files
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json', webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', glb: 'model/gltf-binary', mp3: 'audio/mpeg', woff2: 'font/woff2' }, zip = new Map();
const srv = http.createServer((q, r) => { const u = decodeURIComponentSafe(q.url.split('?')[0]); if (u === '/health') { r.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return r.end(JSON.stringify({ salitre: 1, players: counts(), max: MAX })); }
  if (u === '/top') { r.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return r.end(top()); }
  if (q.method !== 'GET' && q.method !== 'HEAD') { r.writeHead(405); return r.end(); } const f = path.join(WEB, u === '/' ? 'index.html' : u); if (!u || !f.startsWith(WEB + path.sep) || /[\\/]\.|(^|\/)(test\d?|icons)\.html$/.test(u)) { r.writeHead(404); return r.end('Not found'); }
  fs.stat(f, (e, st) => { if (e || !st.isFile()) { r.writeHead(404); return r.end('Not found'); } const ext = f.split('.').pop(), tag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`, h = { 'content-type': MIME[ext] || 'application/octet-stream', etag: tag, 'cache-control': ['html', 'js', 'css', 'json'].includes(ext) ? 'no-cache' : 'public, max-age=86400', 'x-content-type-options': 'nosniff' }; if (q.headers['if-none-match'] === tag) { r.writeHead(304, h); return r.end(); }
    if (['html', 'js', 'css', 'json', 'glb'].includes(ext) && /\bgzip\b/.test(q.headers['accept-encoding'] || '')) { const k = f + tag, go = b => { r.writeHead(200, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': b.length }); r.end(q.method === 'HEAD' ? undefined : b); }; if (zip.has(k)) return go(zip.get(k)); return fs.readFile(f, (e, b) => { if (e) { r.writeHead(500); return r.end(); } zlib.gzip(b, { level: 6 }, (e, z) => { if (e) { r.writeHead(500); return r.end(); } if (z.length < 6e5) zip.set(k, z); go(z); }); }); }
    r.writeHead(200, { ...h, 'content-length': st.size }); if (q.method === 'HEAD') return r.end(); fs.createReadStream(f).on('error', () => r.destroy()).pipe(r); }); });
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return ''; } }
const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: { threshold: 1024 } });
srv.on('upgrade', (q, s, h) => { if (q.url.split('?')[0] !== '/ws' || clients.size > 400) return s.destroy(); wss.handleUpgrade(q, s, h, ws => new Client(ws)); });

// ---------- clock: positions 15 times a second, world time each second, disk every 30 seconds
setInterval(() => { for (const R of Object.values(rooms)) { let u, n = 0; for (const c of R.C.values()) if (c.new) { c.new = false; (u ||= {})[c.id] = c.pres; n++; } if (n) R.all({ t: 'ps', u }); } }, 66);
let last = now(), beat = 0; setInterval(() => { const t = now(), dt = t - last; last = t; for (const R of Object.values(rooms)) R.tick(dt); if (++beat % 30) return; for (const R of Object.values(rooms)) { if (R.C.size) R.dirty = true; R.save(); if (R.def && !R.C.size && Date.now() - R.def.used > OLD) drop(R); } for (const c of clients) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; c.ws.ping(); } }, 1000);
const end = () => { for (const R of Object.values(rooms)) { R.dirty = true; R.save(); } process.exit(0); }; process.on('SIGTERM', end); process.on('SIGINT', end);
srv.listen(PORT, '0.0.0.0', () => console.log(`Corroded server on port ${PORT}, web ${WEB}, data ${DATA}`));
