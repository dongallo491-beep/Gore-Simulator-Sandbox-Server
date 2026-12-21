// Servidor del Mapa de supervivencia. No necesita instalar nada: solo Node.js.
// Sirve index.html y coordina las salas por WebSocket en /ws
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const PORT = process.env.PORT || 8080, MAX_SALA = 24, MAX_TOTAL = 200, MUNDO = 4096;
const ACC = new Set(['Saltar', 'HachaSaltar', 'AtaqueRapido', 'SacarHacha', 'GuardarHacha']);

// ---------- pagina ----------
const archivo = [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')].find(f => fs.existsSync(f));
const html = archivo ? fs.readFileSync(archivo) : Buffer.from('Falta index.html'), gz = zlib.gzipSync(html, { level: 6 }), tag = '"' + crypto.createHash('sha1').update(html).digest('hex').slice(0, 16) + '"';
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0];
  if (u === '/salud') { r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(JSON.stringify({ juego: 'mapa-supervivencia', jugadores: total })); }
  if (u !== '/' && u !== '/index.html') { r.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return r.end('No encontrado'); }
  const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: tag, Vary: 'Accept-Encoding' };
  if (q.headers['if-none-match'] === tag || q.headers['if-none-match'] === 'W/' + tag) { r.writeHead(304, h); return r.end(); }
  const z = /\bgzip\b/.test(q.headers['accept-encoding'] || ''), b = z ? gz : html; if (z) h['Content-Encoding'] = 'gzip'; h['Content-Length'] = b.length;
  r.writeHead(archivo ? 200 : 500, h); r.end(q.method === 'HEAD' ? undefined : b);
});

// ---------- WebSocket minimo ----------
const marco = (d, op = 1) => { const b = Buffer.isBuffer(d) ? d : Buffer.from(d), n = b.length; const h = n < 126 ? Buffer.from([128 | op, n]) : n < 65536 ? Buffer.from([128 | op, 126, n >> 8, n & 255]) : (() => { const x = Buffer.alloc(10); x[0] = 128 | op; x[1] = 127; x.writeUInt32BE(0, 2); x.writeUInt32BE(n, 6); return x; })(); return Buffer.concat([h, b]); };
srv.on('upgrade', (q, s) => {
  const k = q.headers['sec-websocket-key']; if (q.url.split('?')[0] !== '/ws' || !k || total >= MAX_TOTAL) return s.destroy();
  s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(k + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  s.setNoDelay(true); s.setTimeout(0); total++;
  const c = { s, id: ++ids, vivo: Date.now(), cupo: 60, sala: null, n: '', p: null, nuevo: false, fin: false, manda(m) { if (!c.fin && s.writable && s.writableLength < 262144) s.write(marco(m)); } };
  const cerrar = () => { if (c.fin) return; c.fin = true; total--; clientes.delete(c); salir(c); s.destroy(); }; c.cerrar = cerrar; clientes.add(c);
  let buf = Buffer.alloc(0);
  s.on('data', d => { buf = buf.length ? Buffer.concat([buf, d]) : d; if (buf.length > 16384) return cerrar();
    while (buf.length >= 2 && !c.fin) { const op = buf[0] & 15; let n = buf[1] & 127, o = 2; if (!(buf[1] & 128) || !(buf[0] & 128) || n === 127) return cerrar(); if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; } if (n > 2048) return cerrar(); if (buf.length < o + 4 + n) return;
      const m = buf.subarray(o, o + 4), b = Buffer.from(buf.subarray(o + 4, o + 4 + n)); for (let i = 0; i < n; i++) b[i] ^= m[i & 3]; buf = buf.subarray(o + 4 + n); c.vivo = Date.now();
      if (op === 8) return cerrar(); if (op === 9) { s.write(marco(b, 10)); continue; } if (op !== 1) continue; if (--c.cupo < 0) return cerrar(); let j; try { j = JSON.parse(b.toString()); } catch { continue; } if (j && typeof j === 'object') try { mensaje(c, j); } catch (e) { console.error(e); } } });
  s.on('close', cerrar); s.on('error', cerrar); s.on('end', cerrar);
});

// ---------- salas ----------
let total = 0, ids = 0; const clientes = new Set(), salas = new Map();
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codigo = () => { let c; do { c = Array.from({ length: 4 }, () => LETRAS[crypto.randomInt(LETRAS.length)]).join(''); } while (salas.has(c)); return c; };
const num = (v, a, b) => Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : null;
function posicion(p) { if (!Array.isArray(p) || p.length !== 8) return null; const o = [num(p[0], 0, MUNDO), num(p[1], 0, MUNDO), num(p[2], -10, 10), num(p[3], -2, 2), num(p[4], 0, 6), num(p[5], 0, 7), num(p[6], -4, 4), num(p[7], 0, 1e9)]; if (o.includes(null)) return null; o[5] |= 0; o[7] |= 0; return o; }
const ficha = c => ({ id: c.id, n: c.n, p: c.p });
function aTodos(sala, m, menos) { const t = JSON.stringify(m); for (const o of sala.j) if (o !== menos) o.manda(t); }
function salir(c) { const s = c.sala; if (!s) return; c.sala = null; s.j.delete(c); aTodos(s, { t: 'chau', id: c.id }); if (!s.j.size && s.cod !== 'MUNDO') { s.vacia = Date.now(); } }
function mensaje(c, m) {
  if (m.t === 'entrar') { if (c.sala) return; const p = posicion(m.p); if (!p) return; let cod = typeof m.sala === 'string' ? m.sala.toUpperCase().slice(0, 6) : '';
    if (!cod) { if (salas.size > 300) return c.manda(JSON.stringify({ t: 'no', m: 'Hay demasiadas salas abiertas. Probá en un rato.' })); cod = codigo(); salas.set(cod, { cod, j: new Set() }); } else if (!salas.has(cod) && (cod === 'MUNDO' || (m.re === 1 && salas.size <= 300 && /^[A-Z0-9]{4}$/.test(cod)))) salas.set(cod, { cod, j: new Set() });
    const s = salas.get(cod); if (!s) return c.manda(JSON.stringify({ t: 'no', m: 'No existe la sala ' + cod.replace(/[^A-Z0-9]/g, '') + '. Revisá el código.' })); if (s.j.size >= MAX_SALA) return c.manda(JSON.stringify({ t: 'no', m: 'La sala está llena.' }));
    c.n = (typeof m.n === 'string' ? m.n : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 14) || 'Superviviente'; c.p = p; c.manda(JSON.stringify({ t: 'hola', id: c.id, sala: cod, j: [...s.j].map(ficha) })); aTodos(s, { t: 'nuevo', j: ficha(c) }); s.j.add(c); c.sala = s; return; }
  if (!c.sala) return;
  if (m.t === 'p') { const p = posicion(m.p); if (p) { c.p = p; c.nuevo = true; } }
  else if (m.t === 'a' && ACC.has(m.n)) aTodos(c.sala, { t: 'a', id: c.id, n: m.n }, c);
}
const t0 = Date.now();
setInterval(() => { const T = Date.now() - t0; for (const s of salas.values()) { const p = []; for (const c of s.j) if (c.nuevo) { c.nuevo = false; p.push([c.id, ...c.p]); } if (!p.length) continue; const t = marco(JSON.stringify({ t: 's', T, p })); for (const c of s.j) if (c.s.writable && c.s.writableLength < 65536) c.s.write(t); } }, 66);
setInterval(() => { for (const c of clientes) c.cupo = Math.min(60, c.cupo + 40); }, 1000);
setInterval(() => { const a = Date.now(); for (const c of clientes) { if (a - c.vivo > 45000) c.cerrar(); else c.s.write(marco('', 9)); } for (const [k, s] of salas) if (k !== 'MUNDO' && !s.j.size && a - s.vacia > 600000) salas.delete(k); }, 15000);
srv.listen(PORT, () => console.log('Mapa de supervivencia en el puerto ' + PORT));
