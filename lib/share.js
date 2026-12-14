'use strict';
// نقل ملفات بين الأجهزة اللي على نفس الشبكة (نفس الـIP العام) أو بنفس "كود الغرفة".
//  - السيرفر بيعمل: تعارف (SSE) + إشارات WebRTC + طلب موافقة. الملف نفسه بيروح مباشر بين الجهازين (P2P).
//  - لو P2P مانفعش: بديل عن طريق السيرفر (ريلاي): الملف بيترفع لملف مؤقت وبيتحمّل مرة واحدة وبيتمسح.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');

const TMP = path.join(os.tmpdir(), 'nexview-share');
const MAX_TOTAL = (+process.env.SHARE_TMP_MB || 1024) * 1048576;      // أقصى مساحة مؤقتة للريلاي
const CHUNK_MAX = 2 * 1048576 + 4096;
const TTL = 30 * 60000;
const TYPES = new Set(['request', 'accept', 'reject', 'cancel', 'offer', 'answer', 'ice', 'relay-fallback', 'done']);
const hex16 = /^[a-f0-9]{16}$/;

function ipGroup(ip) {                      // IPv4 زي ما هو، وIPv6 بالـ/64 (الأجهزة على نفس الراوتر)
  ip = String(ip || '').replace(/^::ffff:/i, '').toLowerCase();
  if (!ip.includes(':')) return ip;
  const [a, b] = ip.split('::'), h1 = a ? a.split(':') : [], h2 = b ? b.split(':') : [];
  const full = b === undefined ? h1 : [...h1, ...Array(Math.max(0, 8 - h1.length - h2.length)).fill('0'), ...h2];
  return 'v6:' + full.slice(0, 4).map(x => x.padStart(4, '0')).join(':');
}
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24);
const fileLabel = s => String(s || 'file').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').trim().slice(0, 180) || 'file';

module.exports = function createShare({ store, sendJson, readBody, onBytes, over }) {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  try { fs.mkdirSync(TMP, { recursive: true }); } catch {}

  let ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  try { if (process.env.SHARE_ICE) ICE = JSON.parse(process.env.SHARE_ICE); } catch {}

  const peers = new Map(), byToken = new Map(), transfers = new Map();
  const settings = () => store.settings;
  const relayMB = () => +settings().shareRelayMB || 0;
  const visible = (a, b) => a !== b && (a.ipg === b.ipg || (a.room && a.room === b.room));
  const ev = (p, name, data) => { try { p.res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch {} };
  const pushPeers = p => ev(p, 'peers', [...peers.values()].filter(q => visible(p, q)).map(q => ({ id: q.id, name: q.name, kind: q.kind })));
  function around(p, before) {
    const set = new Set([p, ...(before || []), ...[...peers.values()].filter(q => visible(p, q))]);
    for (const q of set) if (peers.get(q.id) === q) pushPeers(q);
  }
  function rmFiles(t) { t.files.forEach((f, i) => { try { fs.unlinkSync(path.join(TMP, t.tid + '-' + i)); } catch {} }); }
  function endTransfer(t, notify, why) {
    if (!transfers.has(t.tid)) return;
    transfers.delete(t.tid); rmFiles(t);
    if (notify) { const q = peers.get(notify.id === t.from ? t.to : t.from); if (q) ev(q, 'msg', { from: { id: notify.id, name: notify.name }, type: why || 'cancel', tid: t.tid, data: {} }); }
  }
  function drop(p, silent) {
    if (peers.get(p.id) !== p) return;
    peers.delete(p.id); byToken.delete(p.token); clearInterval(p.ka);
    for (const t of [...transfers.values()]) if (t.from === p.id || t.to === p.id) endTransfer(t, p);
    try { p.res.end(); } catch {}
    if (!silent) around(p);
  }
  const diskUsed = () => { let n = 0; for (const t of transfers.values()) for (const f of t.files) n += f.got || 0; return n; };
  setInterval(() => { const lim = Date.now() - TTL; for (const t of [...transfers.values()]) if (t.created < lim) endTransfer(t); }, 60000).unref();

  const peerOf = (req, q) => byToken.get(String(req.headers['x-share-token'] || (q && q.get('token')) || ''));

  function status(res) {
    sendJson(res, 200, { enabled: !!settings().shareOn, relayMB: relayMB(), ice: ICE });
  }

  function events(req, res, ip, q) {
    if (!settings().shareOn) return sendJson(res, 403, { error: 'disabled' });
    const id = q.get('id') || '';
    if (!hex16.test(id)) return sendJson(res, 400, { error: 'bad id' });
    const ipg = ipGroup(ip);
    const old = peers.get(id);
    if (old && old.ipg !== ipg) return sendJson(res, 409, { error: 'id in use' });
    if (old) drop(old, true);
    if (peers.size >= 2000 || [...peers.values()].filter(x => x.ipg === ipg).length >= 30) return sendJson(res, 503, { error: 'busy' });
    const room = String(q.get('room') || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
    const p = { id, token: crypto.randomBytes(12).toString('hex'), name: cleanName(q.get('name')) || 'جهاز', kind: q.get('kind') === 'mobile' ? 'mobile' : 'desktop', ip, ipg, room, res };
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    try { req.socket.setTimeout(0); req.socket.setNoDelay(true); req.socket.setKeepAlive(true); } catch {}
    res.write('retry: 3000\n\n');
    peers.set(id, p); byToken.set(p.token, p);
    p.ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 20000);
    ev(p, 'hello', { token: p.token, id });
    req.on('close', () => drop(p));
    around(p);
  }

  function setMe(req, res) {
    const p = peerOf(req); if (!p) return sendJson(res, 401, { error: 'no peer' });
    readBody(req, 1000, body => {
      let d; try { d = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad' }); }
      const before = [...peers.values()].filter(q => visible(p, q));
      if (typeof d.name === 'string' && cleanName(d.name)) p.name = cleanName(d.name);
      if (typeof d.room === 'string') p.room = d.room.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
      around(p, before); sendJson(res, 200, { ok: true });
    });
  }

  function send(req, res) {
    const p = peerOf(req); if (!p) return sendJson(res, 401, { error: 'no peer' });
    readBody(req, 70000, body => {
      let d; try { d = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      const type = String(d.type || ''), tid = String(d.tid || '');
      if (!TYPES.has(type) || !hex16.test(tid)) return sendJson(res, 400, { error: 'bad message' });
      const q = peers.get(String(d.to || ''));
      if (!q || !visible(p, q)) return sendJson(res, 404, { error: 'الجهاز مش متاح' });
      let data = d.data === undefined ? {} : d.data;
      if (type === 'request') {
        if (!settings().shareOn) return sendJson(res, 403, { error: 'disabled' });
        if (transfers.has(tid)) return sendJson(res, 400, { error: 'dup' });
        const raw = Array.isArray(d.data && d.data.files) ? d.data.files.slice(0, 50) : [];
        const files = raw.map(f => ({ name: fileLabel(f && f.name), size: Number.isFinite(+f.size) && +f.size >= 0 ? +f.size : -1, got: 0, seq: 0, ready: false }));
        if (!files.length || files.some(f => f.size < 0)) return sendJson(res, 400, { error: 'ملفات غير صالحة' });
        let active = 0; for (const t of transfers.values()) if (t.from === p.id) active++;
        if (active >= 5) return sendJson(res, 429, { error: 'عندك تحويلات كتير شغالة' });
        const mode = ['auto', 'p2p', 'relay'].includes(d.data.mode) ? d.data.mode : 'auto';
        const cap = relayMB() * 1048576, relayOk = cap > 0 && files.every(f => f.size <= cap);
        if (mode === 'relay' && !relayOk) return sendJson(res, 400, { error: cap > 0 ? 'الملف أكبر من الحد المسموح عن طريق السيرفر (' + relayMB() + ' MB)' : 'التحويل عن طريق السيرفر مقفول' });
        transfers.set(tid, { tid, from: p.id, to: q.id, files, mode, relayOk, created: Date.now(), status: 'pending' });
        data = { files: files.map(f => ({ name: f.name, size: f.size })), mode, relayOk };
      } else {
        const t = transfers.get(tid);
        if (!t || !((t.from === p.id && t.to === q.id) || (t.to === p.id && t.from === q.id))) return sendJson(res, 404, { error: 'التحويل مش موجود' });
        if (type === 'accept') { if (p.id !== t.to) return sendJson(res, 403, { error: 'no' }); t.status = 'accepted'; }
        else if (type === 'relay-fallback') { if (p.id !== t.from || !t.relayOk) return sendJson(res, 400, { error: 'relay not allowed' }); t.status = 'relay'; }
        else if (type === 'reject' || type === 'cancel') { endTransfer(t); }
        else if (type === 'done') { if (p.id === t.from || p.id === t.to) endTransfer(t); }
      }
      ev(q, 'msg', { from: { id: p.id, name: p.name }, type, tid, data });
      sendJson(res, 200, { ok: true });
    });
  }

  function up(req, res, auth, ip, m, q) {
    const p = peerOf(req); if (!p) return sendJson(res, 401, { error: 'no peer' });
    const t = transfers.get(m[1]), i = +m[2];
    if (!t || t.from !== p.id || !t.relayOk || !Number.isInteger(i) || !t.files[i] || (t.status !== 'accepted' && t.status !== 'relay')) return sendJson(res, 404, { error: 'مش مسموح' });
    if (over && over(auth, ip)) return sendJson(res, 429, { error: 'وصلت للحد اليومي' });
    const f = t.files[i], seq = +q.get('seq'), last = q.get('last') === '1';
    if (seq !== f.seq) return sendJson(res, 409, { error: 'ترتيب غلط' });
    const cap = relayMB() * 1048576, file = path.join(TMP, t.tid + '-' + i);
    t.status = 'relay';
    let n = 0, dead = false;
    const ws = fs.createWriteStream(file, { flags: seq === 0 ? 'w' : 'a' });
    const fail = (code, msg) => { if (dead) return; dead = true; try { req.unpipe(ws); ws.destroy(); } catch {} f.got = 0; f.seq = 0; try { fs.unlinkSync(file); } catch {} sendJson(res, code, { error: msg }); };
    req.on('data', c => { n += c.length; if (n > CHUNK_MAX) fail(413, 'القطعة كبيرة'); else if (f.got + n > cap || f.got + n > f.size || diskUsed() + n > MAX_TOTAL) fail(413, f.got + n > f.size ? 'حجم أكبر من المُعلن' : 'السيرفر مليان أو الملف أكبر من الحد'); });
    req.on('aborted', () => fail(400, 'اتقطع'));
    ws.on('error', () => fail(500, 'خطأ كتابة'));
    ws.on('finish', () => {
      if (dead) return;
      f.got += n; f.seq++; onBytes && onBytes(auth, ip, n);
      if (last) {
        if (f.got !== f.size) return fail(400, 'الحجم مش مطابق');
        f.ready = true; const to = peers.get(t.to); if (to) ev(to, 'relay-ready', { tid: t.tid, i });
      }
      sendJson(res, 200, { ok: true });
    });
    req.pipe(ws);
  }

  function down(req, res, auth, ip, m, q) {
    const p = peerOf(req, q); if (!p) { res.writeHead(401); return res.end('no peer'); }
    const t = transfers.get(m[1]), i = +m[2], f = t && t.files[i];
    if (!t || t.to !== p.id || !f || !f.ready) { res.writeHead(404); return res.end('not found'); }
    const file = path.join(TMP, t.tid + '-' + i);
    let st; try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end('gone'); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)) });
    const rs = fs.createReadStream(file); rs.pipe(res);
    res.on('close', () => {
      rs.destroy();
      if (!res.writableFinished) return;                       // التحميل اتقطع: الملف يفضل متاح لحد ما يخلص
      onBytes && onBytes(auth, ip, st.size);
      f.ready = false; f.done = true; try { fs.unlinkSync(file); } catch {}
      const s = peers.get(t.from); if (s) ev(s, 'msg', { from: { id: p.id, name: p.name }, type: 'downloaded', tid: t.tid, data: { i } });
      if (t.files.every(x => x.done)) transfers.delete(t.tid);
    });
  }

  function handle(req, res, url, auth, ip) {
    const q = new URL(req.url, 'http://x').searchParams;
    let m;
    if (url === '/_share/status' && req.method === 'GET') return status(res);
    if (url === '/_share/events' && req.method === 'GET') return events(req, res, ip, q);
    if (url === '/_share/send' && req.method === 'POST') return send(req, res);
    if (url === '/_share/me' && req.method === 'POST') return setMe(req, res);
    if ((m = url.match(/^\/_share\/up\/([a-f0-9]{16})\/(\d{1,2})$/)) && req.method === 'POST') return up(req, res, auth, ip, m, q);
    if ((m = url.match(/^\/_share\/down\/([a-f0-9]{16})\/(\d{1,2})$/)) && req.method === 'GET') return down(req, res, auth, ip, m, q);
    res.writeHead(404); res.end('Not found');
  }
  return { handle, stats: () => ({ peers: peers.size, transfers: transfers.size, disk: diskUsed() }) };
};
