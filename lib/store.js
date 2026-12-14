'use strict';
// تخزين المفاتيح والجلسات في ملف JSON (على Railway لازم Volume عشان يفضل بعد الـ redeploy)
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';           // من غير 0/O/1/I عشان مفيش لخبطة
const DAY = 864e5, SESSION_TTL = 30 * DAY;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const normKey = k => String(k || '').trim().toUpperCase().replace(/\s+/g, '');

class Store {
  constructor(dir) {
    this.dir = dir; this.file = path.join(dir, 'data.json'); this.dirty = false; this.persistent = false;
    this.data = { secret: crypto.randomBytes(24).toString('hex'), keys: [], bans: [], blocked: [], stats: { since: Date.now(), total: 0, hosts: {} }, settings: { open: false, announce: '', logSites: true, logDays: 14, guestMB: 0, guestRate: 0, shareOn: true, shareRelayMB: 50 } };
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (d && d.secret) Object.assign(this.data, d); } catch {}
    if (!Array.isArray(this.data.bans)) this.data.bans = [];
    if (!this.data.settings) this.data.settings = { open: false };
    if (typeof this.data.settings.announce !== 'string') this.data.settings.announce = '';
    if (typeof this.data.settings.logSites !== 'boolean') this.data.settings.logSites = true;
    if (!(this.data.settings.logDays >= 1)) this.data.settings.logDays = 14;
    if (typeof this.data.settings.shareOn !== 'boolean') this.data.settings.shareOn = true;
    if (!(this.data.settings.shareRelayMB >= 0)) this.data.settings.shareRelayMB = 50;
    for (const k of ['guestMB', 'guestRate']) if (!(this.data.settings[k] >= 0)) this.data.settings[k] = 0;
    if (!Array.isArray(this.data.blocked)) this.data.blocked = [];
    if (!this.data.stats || !this.data.stats.hosts) this.data.stats = { since: Date.now(), total: 0, hosts: {} };
    this.rebuildBans(); this.rebuildBlocked();
    this.flush(true);
    setInterval(() => this.flush(), 5000).unref();
    process.on('SIGTERM', () => { this.flush(); process.exit(0); });
  }
  flush(force) {
    if (!this.dirty && !force) return;
    try { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.data)); fs.renameSync(tmp, this.file); this.dirty = false; this.persistent = true; }
    catch (e) { this.persistent = false; if (force) console.error('[store] مش قادر أكتب في', this.dir, '(' + (e.code || e.message) + ') - المفاتيح هتتمسح عند الريستارت'); }
  }
  // ---- إعدادات وحظر ----
  get settings() { return this.data.settings; }
  setOpen(v) { this.data.settings.open = !!v; this.dirty = true; this.flush(); }
  normIp(ip) { return String(ip || '').trim().toLowerCase().replace(/^::ffff:/, ''); }
  rebuildBans() { this.bset = new Set(this.data.bans.map(b => b.ip)); }
  isBanned(ip) { return this.bset.size > 0 && this.bset.has(this.normIp(ip)); }
  ban(ip, reason) {
    ip = this.normIp(ip); if (!ip) return false;
    if (!this.bset.has(ip)) this.data.bans.unshift({ ip, reason: String(reason || '').slice(0, 80), at: Date.now() });
    this.rebuildBans(); this.dirty = true; this.flush(); return true;
  }
  unban(ip) { ip = this.normIp(ip); this.data.bans = this.data.bans.filter(b => b.ip !== ip); this.rebuildBans(); this.dirty = true; this.flush(); return true; }
  setLimits(mb, rate) {
    const n = v => Number.isFinite(+v) && +v >= 0 ? Math.min(+v, 1e7) : null;
    if (n(mb) !== null) this.data.settings.guestMB = Math.round(n(mb));
    if (n(rate) !== null) this.data.settings.guestRate = Math.round(n(rate));
    this.dirty = true; this.flush();
  }
  setShare(on, mb) {
    if (typeof on === 'boolean') this.data.settings.shareOn = on;
    if (Number.isFinite(+mb) && +mb >= 0 && mb !== '' && mb !== null) this.data.settings.shareRelayMB = Math.min(Math.round(+mb), 5000);
    this.dirty = true; this.flush();
  }
  // ---- سجل المواقع (دومين بس، من غير مسارات/بحث، وبيتمسح تلقائي) ----
  setLog(on, days) { if (typeof on === 'boolean') this.data.settings.logSites = on; if (days >= 1 && days <= 90) this.data.settings.logDays = Math.round(days); this.dirty = true; this.flush(); }
  logSite(rec, host) {
    if (!this.data.settings.logSites || !rec) return;
    const m = rec.sites || (rec.sites = {}), e = m[host] || (m[host] = { n: 0, last: 0 }); e.n++; e.last = Date.now();
    const ks = Object.keys(m); if (ks.length > 150) { ks.sort((a, b) => m[a].last - m[b].last).slice(0, 30).forEach(k => delete m[k]); }
    this.dirty = true;
  }
  sitesOf(m) { m = m || {}; return Object.keys(m).map(h => ({ host: h, n: m[h].n, last: m[h].last })).sort((a, b) => b.last - a.last); }
  purgeSites(extra) {
    const lim = Date.now() - this.data.settings.logDays * 864e5, cut = m => { if (m) for (const h in m) if (m[h].last < lim) delete m[h]; };
    for (const k of this.data.keys) cut(k.sites); if (extra) extra(cut); this.dirty = true;
  }
  clearSites(id) { for (const k of this.data.keys) if (!id || k.id === id) k.sites = {}; this.dirty = true; this.flush(); }
  setAnnounce(t) { this.data.settings.announce = String(t || '').trim().slice(0, 300); this.dirty = true; this.flush(); }
  // ---- مواقع محجوبة (بيحطها الأدمن من اللوحة) ----
  normDomain(d) { return String(d || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:?#].*$/, '').replace(/^www\./, '').replace(/\.$/, ''); }
  rebuildBlocked() { this.blk = this.data.blocked.slice(); }
  blockedHit(h) { return this.blk.length > 0 && this.blk.some(b => h === b || h.endsWith('.' + b)); }
  block(d) {
    d = this.normDomain(d); if (!/^([a-z0-9-]+\.)+[a-z0-9-]{2,}$/.test(d)) return 'الدومين غير صحيح (مثلاً: example.com)';
    if (!this.data.blocked.includes(d)) { if (this.data.blocked.length >= 500) return 'وصلت للحد الأقصى (500)'; this.data.blocked.unshift(d); }
    this.rebuildBlocked(); this.dirty = true; this.flush(); return null;
  }
  unblock(d) { d = this.normDomain(d); this.data.blocked = this.data.blocked.filter(x => x !== d); this.rebuildBlocked(); this.dirty = true; this.flush(); }
  // ---- استهلاك ----
  addUsage(rec, host, bytes) {
    const st = this.data.stats; st.total += bytes; if (rec) rec.bytes = (rec.bytes || 0) + bytes;
    const h = st.hosts[host] || (st.hosts[host] = { n: 0, b: 0 }); h.n++; h.b += bytes;
    const ks = Object.keys(st.hosts);
    if (ks.length > 450) { ks.sort((a, b) => st.hosts[b].b - st.hosts[a].b).slice(300).forEach(k => delete st.hosts[k]); }
    this.dirty = true;
  }
  topHosts(n) { const h = this.data.stats.hosts; return Object.keys(h).map(k => ({ host: k, n: h[k].n, b: h[k].b })).sort((a, b) => b.b - a.b).slice(0, n); }
  resetStats() { this.data.stats = { since: Date.now(), total: 0, hosts: {} }; for (const k of this.data.keys) k.bytes = 0; this.dirty = true; this.flush(); }
  // ---- نسخة احتياطية ----
  restore(o) {
    const d = o && o.data; if (!d || !Array.isArray(d.keys)) return 'الملف مش نسخة احتياطية صالحة';
    if (d.keys.length > 5000) return 'عدد المفاتيح كبير جداً';
    const num = v => Number.isFinite(+v) && +v >= 0 ? +v : 0, keys = [];
    for (const k of d.keys) {
      if (!k || !/^[a-f0-9]{10}$/.test(String(k.id)) || !/^[a-f0-9]{64}$/.test(String(k.hash))) return 'الملف فيه مفاتيح غير صالحة';
      const sessions = {}; if (k.sessions && typeof k.sessions === 'object') for (const x in k.sessions) if (/^[a-f0-9]{16}$/.test(x) && Number.isFinite(+k.sessions[x])) sessions[x] = +k.sessions[x];
      keys.push({ id: k.id, label: String(k.label || '').slice(0, 60) || 'بدون اسم', note: String(k.note || '').slice(0, 200), hash: k.hash, hint: String(k.hint || '').slice(0, 20),
        created: num(k.created), expires: num(k.expires), enabled: k.enabled !== false, maxDevices: num(k.maxDevices), sessions, logins: num(k.logins), requests: num(k.requests), bytes: num(k.bytes), lastUsed: num(k.lastUsed), lastIp: String(k.lastIp || '').slice(0, 45) });
    }
    try { fs.writeFileSync(this.file + '.bak', JSON.stringify(this.data)); } catch {}   // نسخة من الحالة قبل الاسترجاع
    this.data.keys = keys;
    this.data.bans = (Array.isArray(d.bans) ? d.bans : []).filter(b => b && typeof b.ip === 'string' && /^[0-9a-f:.]{3,45}$/.test(b.ip)).map(b => ({ ip: b.ip, reason: String(b.reason || '').slice(0, 80), at: num(b.at) })).slice(0, 5000);
    this.data.blocked = (Array.isArray(d.blocked) ? d.blocked : []).map(x => this.normDomain(x)).filter(x => /^([a-z0-9-]+\.)+[a-z0-9-]{2,}$/.test(x)).slice(0, 500);
    const st = d.settings || {}; this.data.settings = { open: !!st.open, announce: String(st.announce || '').slice(0, 300), logSites: st.logSites !== false, logDays: st.logDays >= 1 ? +st.logDays : 14, guestMB: st.guestMB >= 0 ? +st.guestMB : 0, guestRate: st.guestRate >= 0 ? +st.guestRate : 0, shareOn: st.shareOn !== false, shareRelayMB: st.shareRelayMB >= 0 ? +st.shareRelayMB : 50 };
    if (typeof d.secret === 'string' && /^[a-f0-9]{32,}$/.test(d.secret)) this.data.secret = d.secret;
    this.rebuildBans(); this.rebuildBlocked(); this.dirty = true; this.flush(true); return null;
  }
  get secret() { return this.data.secret; }
  sign(id, sess) { return crypto.createHmac('sha256', this.secret).update(id + '.' + sess).digest('hex').slice(0, 32); }

  // ---- مفاتيح ----
  create({ label, days, maxDevices, note, key: custom }) {
    let key, now = Date.now();
    if (custom != null && String(custom).trim() !== '') {          // مفتاح مخصوص بيكتبه الأدمن
      key = String(custom).trim();
      if (/\s/.test(key)) return { err: 'المفتاح مينفعش فيه مسافات' };
      if (key.length < 6 || key.length > 64) return { err: 'المفتاح لازم يكون من 6 لـ 64 حرف' };
      if (this.data.keys.some(k => k.hash === sha(normKey(key)))) return { err: 'المفتاح ده موجود قبل كده' };
    } else {
      const b = crypto.randomBytes(16); let s = '';
      for (let i = 0; i < 16; i++) s += ALPHA[b[i] % 32];
      key = 'PX-' + s.match(/.{4}/g).join('-');
    }
    days = Math.max(0, Math.min(3650, +days || 0)); maxDevices = Math.max(0, Math.min(1000, +maxDevices || 0));
    const rec = { id: crypto.randomBytes(5).toString('hex'), label: String(label || '').slice(0, 60) || 'بدون اسم', note: String(note || '').slice(0, 200), hash: sha(normKey(key)), hint: custom != null && String(custom).trim() ? key.slice(0, 2) + '…' + key.slice(-2) : key.slice(0, 7) + '…' + key.slice(-4),
      created: now, expires: days ? now + days * DAY : 0, enabled: true, maxDevices, sessions: {}, logins: 0, requests: 0, lastUsed: 0, lastIp: '' };
    this.data.keys.push(rec); this.dirty = true; this.flush();
    return { key, rec };
  }
  find(id) { return this.data.keys.find(k => k.id === id); }
  status(r) { return !r.enabled ? 'disabled' : (r.expires && r.expires <= Date.now()) ? 'expired' : 'active'; }
  list() {
    return this.data.keys.map(r => ({ id: r.id, label: r.label, note: r.note || '', bytes: r.bytes || 0, top: this.sitesOf(r.sites).sort((a, b) => b.n - a.n).slice(0, 3).map(x => x.host), hint: r.hint, created: r.created, expires: r.expires, status: this.status(r), maxDevices: r.maxDevices,
      devices: Object.keys(r.sessions).length, logins: r.logins, requests: r.requests, lastUsed: r.lastUsed, lastIp: r.lastIp }));
  }
  update(id, action, arg) {
    const r = this.find(id); if (!r) return false;
    if (action === 'toggle') r.enabled = !r.enabled;
    else if (action === 'extend') { const d = Math.max(1, Math.min(3650, +arg || 30)); r.expires = Math.max(r.expires || 0, Date.now()) + d * DAY; }
    else if (action === 'noexpiry') r.expires = 0;
    else if (action === 'reset') r.sessions = {};
    else if (action === 'rename') r.label = String(arg || '').slice(0, 60) || r.label;
    else if (action === 'note') r.note = String(arg || '').slice(0, 200);
    else if (action === 'devices') r.maxDevices = Math.max(0, Math.min(1000, +arg || 0));
    else if (action === 'delete') this.data.keys = this.data.keys.filter(k => k !== r);
    else return false;
    this.dirty = true; this.flush(); return true;
  }

  // ---- دخول وجلسات ----
  login(input, ip) {
    const h = sha(normKey(input)), r = this.data.keys.find(k => k.hash === h);
    if (!r) return { err: 'bad' };
    if (!r.enabled) return { err: 'disabled' };
    if (r.expires && r.expires <= Date.now()) return { err: 'expired' };
    const now = Date.now();
    for (const s in r.sessions) if (now - r.sessions[s] > SESSION_TTL) delete r.sessions[s];
    if (r.maxDevices && Object.keys(r.sessions).length >= r.maxDevices) return { err: 'devices' };
    const sess = crypto.randomBytes(8).toString('hex');
    r.sessions[sess] = now; r.logins++; r.lastUsed = now; r.lastIp = ip || ''; this.dirty = true;
    return { token: r.id + '.' + sess + '.' + this.sign(r.id, sess), rec: r };
  }
  verify(token) {
    const p = String(token || '').split('.'); if (p.length !== 3) return null;
    const r = this.find(p[0]); if (!r) return null;
    const good = Buffer.from(this.sign(p[0], p[1])), got = Buffer.from(p[2]);
    if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) return null;
    if (!r.enabled || (r.expires && r.expires <= Date.now()) || r.sessions[p[1]] === undefined) return null;
    return { rec: r, sess: p[1] };
  }
  touch(a, ip) { const n = Date.now(); a.rec.requests++; a.rec.sessions[a.sess] = n; a.rec.lastUsed = n; if (ip) a.rec.lastIp = ip; this.dirty = true; }
}
module.exports = { Store, sha };
