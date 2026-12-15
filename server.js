'use strict';
// Simple Web Proxy - zero dependencies, Node 18+
const http = require('http'), https = require('https'), zlib = require('zlib'), dns = require('dns');
const net = require('net'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Store } = require('./lib/store');
const { rewriteJs, jsAvailable } = require('./lib/jsrewrite');

const PORT = +process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || process.env.ACCESS_KEY || '';   // كلمة سر الأدمن (لوحة /_admin). لو فاضية: الموقع مفتوح للكل (تطوير بس!)
const ON_RAILWAY = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');   // المفاتيح والكوكيز (على Railway اربط Volume)
const SEARX = (process.env.SEARXNG_URL || '').replace(/\/+$/, '');   // اختياري: عنوان SearXNG بتاعك
const JS_MAX = (+process.env.JS_MAX_MB || 4) * 1048576;
const JS_BYPASS = (process.env.JS_BYPASS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const RATE = +process.env.RATE_LIMIT || 900;                  // طلبات/دقيقة لكل IP
const MAX_REWRITE = (+process.env.MAX_REWRITE_MB || 8) * 1048576;
const TIMEOUT = +process.env.TIMEOUT_MS || 30000;
const TRUST_PROXY = process.env.TRUST_PROXY ? process.env.TRUST_PROXY === '1' : ON_RAILWAY;   // خلف Nginx/Railway
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';      // للتطوير فقط
const JS_REWRITE = process.env.JS_REWRITE !== '0' && jsAvailable;
const BASE = (process.env.BASE_DOMAIN || '').toLowerCase();   // لو اتحط: وضع subdomain لكل موقع
const SUB = !!BASE;
const SCHEME = process.env.PUBLIC_SCHEME || 'https';
const PUBPORT = process.env.PUBLIC_PORT ? ':' + process.env.PUBLIC_PORT : '';
const PORTS = new Set([80, 443, 8080, 8443]);
const PREFIX = '/_px/';
// --- Termux/Android: IPv6 غالباً مش شغال على الشبكة -> IPv4 الأول + fallback سريع ---
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { net.setDefaultAutoSelectFamily(true); net.setDefaultAutoSelectFamilyAttemptTimeout(400); } catch {}
process.on('uncaughtException', e => console.error('[uncaught]', e && e.stack || e));   // مايقعش السيرفر (وده اللي بيطلّع 502 من Cloudflare)
process.on('unhandledRejection', e => console.error('[unhandled]', e));
const AGENTS = { 'https:': new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 8 }), 'http:': new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 8 }) };
const RETRY = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN']);

let BLOCK = (process.env.BLOCKLIST || '').split(',');
try { BLOCK = BLOCK.concat(fs.readFileSync(path.join(__dirname, 'blocklist.txt'), 'utf8').split(/\r?\n/)); } catch {}
BLOCK = BLOCK.map(s => s.trim().toLowerCase()).filter(s => s && !s.startsWith('#'));
const isBlocked = h => BLOCK.some(b => h === b || h.endsWith('.' + b)) || store.blockedHit(h);

const PUB = path.join(__dirname, 'public');
const store = new Store(DATA_DIR);
if (ON_RAILWAY && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR) console.error('[تحذير] مفيش Volume متربط: المفاتيح هتتمسح مع كل redeploy. اربط Volume على /data');
if (!ADMIN_KEY) console.error('[تحذير] ADMIN_KEY مش متظبط: الموقع مفتوح للكل ولوحة الأدمن معطّلة');
const SW_ON = !SUB;
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/_yt': ['yt.html', 'text/html; charset=utf-8', { 'x-content-type-options': 'nosniff' }],
  '/_share': ['share.html', 'text/html; charset=utf-8', { 'x-content-type-options': 'nosniff' }],
  '/shot.js': ['shot.js', 'application/javascript; charset=utf-8'],
  '/px-client.js': ['px-client.js', 'application/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'application/javascript; charset=utf-8', { 'service-worker-allowed': '/' }],
};
for (const k in STATIC) STATIC[k][0] = fs.readFileSync(path.join(PUB, STATIC[k][0]));
STATIC['/'][0] = Buffer.from(STATIC['/'][0].toString('utf8').replace('<!--CFG-->', `<script>window.__CFG=${JSON.stringify({ searx: !!SEARX, sw: SW_ON })}</script>`));
const LOGO_URI = 'data:image/png;base64,' + fs.readFileSync(path.join(PUB, 'logo.png')).toString('base64');
const ADMIN_HTML = Buffer.from(fs.readFileSync(path.join(PUB, 'admin.html'), 'utf8').split('__LOGO__').join(LOGO_URI));

const enc = s => Buffer.from(s).toString('base64url');
const dec = s => Buffer.from(s, 'base64url').toString('utf8');
const parseCookies = h => Object.fromEntries((h || '').split(';').map(c => c.trim().split(/=(.*)/s).slice(0, 2)).filter(a => a[0]));

// ---------- SSRF protection ----------
function isPrivate(ip) {
  if (ALLOW_PRIVATE) return false;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l);
}
// DNS fallback: لو getaddrinfo بتاع Termux فشل (ENOTFOUND) نسأل DNS عام مباشرة
const RES = new dns.Resolver();
try { RES.setServers((process.env.DNS_SERVERS || '1.1.1.1,8.8.8.8,9.9.9.9').split(',').map(s => s.trim()).filter(Boolean)); } catch {}
const DNS_FAIL = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL', 'ENODATA', 'EAI_NODATA', 'EAI_FAIL']);
function resolveFallback(host, cb) {
  RES.resolve4(host, (e4, a4) => {
    RES.resolve6(host, (e6, a6) => {
      const out = [...(a4 || []).map(address => ({ address, family: 4 })), ...(a6 || []).map(address => ({ address, family: 6 }))];
      out.length ? cb(null, out) : cb(e4 || e6);
    });
  });
}
function safeLookup(hostname, opts, cb) {
  const done = (addrs) => {
    if (addrs.some(a => isPrivate(a.address))) return cb(new Error('blocked-address'));
    addrs.sort((a, b) => a.family - b.family);
    if (opts && opts.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  };
  dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
    if (!err) return done(addrs);
    if (!DNS_FAIL.has(err.code)) return cb(err);
    resolveFallback(hostname, (e2, a2) => {
      if (e2) { console.error('[dns] lookup+fallback failed', hostname, err.code, e2.code); return cb(err); }
      console.error('[dns] fallback ok', hostname);
      done(a2);
    });
  });
}

// ---------- Rate limit ----------
const LOOP = /^(::1|127\.|::ffff:127\.)/;
function clientIp(req) {
  const r = req.socket.remoteAddress || '';
  if (LOOP.test(r) && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']).trim();   // cloudflared بيجي من localhost
  if (TRUST_PROXY && req.headers['x-real-ip']) return String(req.headers['x-real-ip']).trim();
  return (TRUST_PROXY && req.headers['x-forwarded-for'] || r).split(',')[0].trim();
}
const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
function limited(ip) { const n = (hits.get(ip) || 0) + 1; hits.set(ip, n); return n > RATE; }

// ---------- Cookie jar (per session) ----------
const jars = new Map(), JFILE = path.join(DATA_DIR, 'cookies.json');
let jarsDirty = false;
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(JFILE, 'utf8')))) jars.set(k, v); } catch {}
function saveJars() {
  if (!jarsDirty) return; jarsDirty = false;
  const now = Date.now(), o = {};
  for (const [k, j] of jars) { const live = j.filter(c => !c.exp || c.exp > now); if (live.length) o[k] = live; }
  try { const t = JFILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, JFILE); } catch {}
}
setInterval(saveJars, 10000).unref();
process.on('SIGTERM', saveJars);
function jarFor(sid) {
  let j = jars.get(sid);
  if (!j) { if (jars.size > 5000) jars.delete(jars.keys().next().value); j = []; jars.set(sid, j); }
  return j;
}
function storeCookies(jar, host, list) {
  for (const c of list) {
    const p = c.split(';'); const [n, ...v] = p[0].split('=');
    const ck = { name: n.trim(), value: v.join('='), domain: host, path: '/', secure: false, exp: 0 };
    for (const a of p.slice(1)) {
      const [k, ...vv] = a.split('='); const key = k.trim().toLowerCase(), val = vv.join('=').trim();
      if (key === 'domain') ck.domain = val.replace(/^\./, '').toLowerCase();
      else if (key === 'path') ck.path = val || '/';
      else if (key === 'secure') ck.secure = true;
      else if (key === 'max-age') ck.exp = Date.now() + (+val) * 1000;
      else if (key === 'expires' && !ck.exp) ck.exp = Date.parse(val) || 0;
    }
    if (!(ck.domain === host || host.endsWith('.' + ck.domain))) continue;
    const i = jar.findIndex(x => x.name === ck.name && x.domain === ck.domain && x.path === ck.path);
    if (i >= 0) jar.splice(i, 1);
    if (ck.exp && ck.exp <= Date.now()) continue;
    jar.push(ck); jarsDirty = true;
  }
}
function cookieHeader(jar, u) {
  const now = Date.now();
  return jar.filter(c => (!c.exp || c.exp > now) && (u.hostname === c.domain || u.hostname.endsWith('.' + c.domain)) &&
    u.pathname.startsWith(c.path) && (!c.secure || u.protocol === 'https:')).map(c => c.name + '=' + c.value).join('; ');
}

// ---------- Origin <-> subdomain id ----------
const SECRET = process.env.SECRET || store.secret;
const OFILE = path.join(DATA_DIR, 'origins.json');
const o2i = new Map(), i2o = new Map();
try { for (const [o, i] of Object.entries(JSON.parse(fs.readFileSync(OFILE, 'utf8')))) { o2i.set(o, i); i2o.set(i, o); } } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; try { fs.writeFileSync(OFILE, JSON.stringify(Object.fromEntries(o2i))); } catch {} } }, 5000).unref();
function oid(origin) {
  let i = o2i.get(origin);
  if (!i) {
    if (o2i.size > 100000) return 'o' + '0'.repeat(20);
    i = 'o' + crypto.createHmac('sha256', SECRET).update(origin).digest('hex').slice(0, 20);
    o2i.set(origin, i); i2o.set(i, origin); dirty = true;
  }
  return i;
}
const subUrl = a => `${SCHEME}://${oid(a.origin)}.${BASE}${PUBPORT}${a.pathname}${a.search}${a.hash}`;

// ---------- Rewriting ----------
const SKIP = /^(#|data:|javascript:|mailto:|tel:|blob:|about:)/i;
// فك روابط التتبع بتاعة محركات البحث (DuckDuckGo / Google / Bing) عشان نروح للموقع مباشرة من غير قفزة زيادة بتفلت بره البروكسي
function unwrap(a) {
  try {
    const h = a.hostname.replace(/^www\./, '');
    let t = null;
    if (h === 'duckduckgo.com' || h === 'html.duckduckgo.com') { if (a.pathname === '/l/' || a.pathname === '/l') t = a.searchParams.get('uddg'); }
    else if (/^google\.[a-z.]+$/.test(h)) { if (a.pathname === '/url') t = a.searchParams.get('q') || a.searchParams.get('url'); }
    else if (h === 'bing.com') {
      if (a.pathname.startsWith('/ck/a')) { const v = a.searchParams.get('u'); if (v && /^a1/.test(v)) t = Buffer.from(v.slice(2), 'base64url').toString('utf8'); }
    }
    if (t && /^https?:\/\//i.test(t)) return new URL(t);
  } catch {}
  return a;
}
function rewriteUrl(u, base) {
  if (!u) return u; u = u.trim();
  if (!u || SKIP.test(u)) return u;
  try {
    let a = new URL(u, base);
    if (!/^https?:$/.test(a.protocol)) return u;
    a = unwrap(a);
    if (SUB) return subUrl(a);
    const h = a.hash; a.hash = '';
    return PREFIX + enc(a.href) + h;
  } catch { return u; }
}
function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => `url(${q}${rewriteUrl(u, base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => `@import ${q}${rewriteUrl(u, base)}${q}`);
}
// srcset: الرابط ممكن يحتوي فواصل (زي cdn-cgi/image/q=78,width=204,...) فمينفعش split على ','.
// بنتبع مواصفات HTML: الرابط = كل حاجة لحد أول مسافة، والفاصلة اللي بعد مسافة (أو في آخر الرابط) هي اللي بتفصل المرشحين.
function rewriteSrcset(str, base) {
  const out = []; let i = 0; const n = str.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(str[i])) i++;
    if (i >= n) break;
    let j = i; while (j < n && !/\s/.test(str[j])) j++;
    let url = str.slice(i, j), desc = ''; i = j;
    if (/,$/.test(url)) url = url.replace(/,+$/, '');
    else { let d = i, depth = 0; while (d < n && !(str[d] === ',' && depth === 0)) { if (str[d] === '(') depth++; else if (str[d] === ')') depth--; d++; } desc = str.slice(i, d).trim(); i = d + 1; }
    if (url) out.push(rewriteUrl(url, base) + (desc ? ' ' + desc : ''));
  }
  return out.join(', ');
}
function rewriteHtml(html, base) {
  let b = base;
  // محتوى السكربتات يتشال مؤقتاً عشان تعديل خصائص الـ HTML مايكسرش الكود
  const bodies = [];
  html = html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (m, open, body, close) => `${open}\u0000S${bodies.push(body) - 1}\u0000${close}`);
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy[^>]*>/gi, '');
  html = html.replace(/<base\s[^>]*href\s*=\s*["']?([^"'\s>]+)["']?[^>]*>/i, (m, h) => { try { b = new URL(h, base).href; } catch {} return ''; });
  html = html.replace(/\s(?:integrity|nonce|crossorigin)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
  html = html.replace(/(\s(?:href|src|action|formaction|poster|data|background)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (m, pre, a, s, u) => `${pre}"${rewriteUrl((a ?? s ?? u).replace(/&amp;/g, '&'), b).replace(/"/g, '%22')}"`);
  html = html.replace(/(\s(?:image)?srcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (m, pre, a, s) =>
    `${pre}"${rewriteSrcset((a ?? s).replace(/&amp;/g, '&'), b).replace(/"/g, '%22')}"`);
  // <meta http-equiv=refresh content="0; url='...'"> (بيدعم الاقتباس الداخلي وغير المقتبس)
  html = html.replace(/<meta\b[^>]*>/gi, tag => {
    if (!/http-equiv\s*=\s*["']?refresh/i.test(tag)) return tag;
    return tag.replace(/(content\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i, (m, pre, a, s, u) => {
      const v = a ?? s ?? u, q = a != null ? '"' : s != null ? "'" : '"';
      const nv = v.replace(/(^\s*[\d.]*\s*[;,]\s*url\s*=\s*)(['"]?)([^'";]+)\2/i, (mm, p2, q2, link) => p2 + q2 + rewriteUrl(link.replace(/&amp;/g, '&'), b).replace(/"/g, '%22') + q2);
      return pre + q + nv + q;
    });
  });
  html = html.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, c, z) => a + rewriteCss(c, b) + z);
  if (JS_REWRITE) {
    const unesc = v => v.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    html = html.replace(/(\son[a-z]+\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (m, pre, a, s2) => {
      const v = a ?? s2, q = a != null ? '"' : "'"; if (!/location/.test(v)) return m;
      const nv = rewriteJs(unesc(v)); if (nv === unesc(v)) return m;
      return pre + q + nv.replace(/&/g, '&amp;').replace(q === '"' ? /"/g : /'/g, q === '"' ? '&quot;' : '&#39;') + q;
    });
  }
  html = html.replace(/(\sstyle\s*=\s*)"([^"]*)"/gi, (m, pre, c) => pre + '"' + rewriteCss(c, b) + '"');
  html = html.replace(/(<script\b([^>]*)>)\u0000S(\d+)\u0000/gi, (m, open, attrs, i) => {
    const body = bodies[+i];
    const t = (attrs.match(/\stype\s*=\s*["']?([^"'\s>]+)/i) || [])[1];
    const isCode = !t || /^(module|(text|application)\/(x-)?(java|ecma)script)$/i.test(t);
    return open + (JS_REWRITE && isCode ? rewriteJs(body) : body);
  });
  const tag = `<script>window.__PX=${JSON.stringify({ base: b, sub: SUB ? { base: BASE, scheme: SCHEME, port: PUBPORT } : null }).replace(/</g, '\\u003c')}</script><script src="${SUB ? SCHEME + '://' + BASE + PUBPORT : ''}/px-client.js"></script>`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + tag) : tag + html;
}

// ---------- Proxy core ----------
const STRIP = new Set(['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security',
  'set-cookie', 'location', 'link', 'alt-svc', 'report-to', 'nel', 'permissions-policy', 'cross-origin-opener-policy',
  'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'clear-site-data', 'reporting-endpoints', 'document-policy', 'require-document-policy', 'origin-agent-cluster', 'connection', 'keep-alive', 'transfer-encoding']);

const ERR_HINTS = {
  ETIMEDOUT: 'الموقع بطيء أو مش بيرد. جرّب تاني بعد شوية.',
  ENOTFOUND: 'مقدرتش ألاقي الموقع. اتأكد إن الرابط مكتوب صح.',
  EAI_AGAIN: 'مقدرتش ألاقي الموقع. اتأكد إن الرابط مكتوب صح.',
  ECONNRESET: 'الموقع قفل الاتصال. ممكن يكون بيمنع الطلبات الجاية من السيرفرات.',
  ECONNREFUSED: 'الموقع رفض الاتصال. ممكن يكون واقع دلوقتي.',
  EPIPE: 'الاتصال اتقطع في النص. جرّب تاني.',
};
function errorPage(res, code, msg, extra = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  const home = (SUB ? SCHEME + '://' + BASE + PUBPORT : '') + '/', hint = ERR_HINTS[extra.code] || '';
  res.end(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;font-family:system-ui,"Segoe UI",Tahoma,sans-serif;color:#eef1fb;text-align:center;background:radial-gradient(520px 300px at 50% 0,#5b6cff30,transparent 70%),#070912}.c{max-width:420px;width:100%;padding:28px 22px;border-radius:24px;background:#ffffff09;border:1px solid #222a4a}.i{font-size:44px;line-height:1}h2{margin:12px 0 6px;font-size:19px}p{margin:6px 0;color:#8f97b8;font-size:14px;line-height:1.7}.h{direction:ltr;unicode-bidi:plaintext;display:inline-block;margin-top:6px;padding:3px 12px;border-radius:99px;background:#0c1020;border:1px solid #222a4a;color:#8f97b8;font-size:12px}.r{display:flex;gap:8px;justify-content:center;margin-top:18px;flex-wrap:wrap}.r a,.r button{padding:11px 20px;border-radius:14px;border:0;font:inherit;font-weight:600;cursor:pointer;text-decoration:none;color:#fff}.p{background:linear-gradient(135deg,#38bdf8,#5b6cff 50%,#8b5cf6)}.s{background:#1a2145;color:#cfd6f5!important}</style><body dir=rtl><div class=c><div class=i>⚠️</div><h2>${msg}</h2>${hint ? '<p>' + hint + '</p>' : ''}${extra.host ? '<span class=h>' + esc(extra.host) + '</span>' : ''}<div class=r><button class=p onclick="location.reload()">↻ حاول تاني</button><a class=s target=_top href="${home}">الرئيسية</a></div></div>`);
}
function decompress(buf, encoding) {
  try {
    if (encoding === 'gzip') return zlib.gunzipSync(buf);
    if (encoding === 'br') return zlib.brotliDecompressSync(buf);
    if (encoding === 'deflate') return zlib.inflateSync(buf);
  } catch {}
  return buf;
}
const hostOf = req => (req.headers.host || '').split(':')[0].toLowerCase();
const isSubHost = req => SUB && hostOf(req) !== BASE && hostOf(req) !== 'www.' + BASE;
const setCookie = (n, v, extra = '') => `${n}=${v}; Path=/; HttpOnly; SameSite=Lax${SUB ? '; Domain=' + BASE : ''}${SCHEME === 'https' ? '; Secure' : ''}${extra}`;
const setAdminCookie = (v, extra = '') => `pxadmin=${v}; Path=/_admin; HttpOnly; SameSite=Strict${SCHEME === 'https' ? '; Secure' : ''}${extra}`;

// returns URL | null (not a proxy request) | 'unknown'
function resolveTarget(req) {
  try {
    if (SUB) {
      const m = hostOf(req).match(/^(o[0-9a-f]{20})\.(.+)$/);
      if (!m || m[2] !== BASE) return null;
      const origin = i2o.get(m[1]); if (!origin) return 'unknown';
      return new URL(req.url, origin);
    }
    if (!req.url.startsWith(PREFIX)) return null;
    const [p, q] = req.url.slice(PREFIX.length).split(/\?(.*)/s);
    const t = new URL(dec(p));
    if (q) t.search = t.search ? t.search + '&' + q : '?' + q;
    return t;
  } catch { return 'invalid'; }
}
function checkTarget(t, req) {
  if (!/^https?:$/.test(t.protocol)) return 'رابط غير صالح';
  const host = t.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = +t.port || (t.protocol === 'https:' ? 443 : 80);
  if (isBlocked(host)) return 'الموقع ده محظور على السيرفر';
  if (host === hostOf(req) || (SUB && (host === BASE || host.endsWith('.' + BASE)))) return 'مينفعش تفتح البروكسي من جوه البروكسي';
  if (!ALLOW_PRIVATE && !PORTS.has(port)) return 'البورت ده غير مسموح';
  if (net.isIP(host) && isPrivate(host)) return 'العنوان ده غير مسموح';
  return null;
}
function upstreamHeaders(req, target, jar) {
  const h = {
    'user-agent': req.headers['user-agent'] || 'Mozilla/5.0',
    'accept': req.headers.accept || '*/*',
    'accept-language': req.headers['accept-language'] || 'en-US,en;q=0.9',
  };
  const ref = req.headers.referer || '', m = !SUB && ref.match(/\/_px\/([^/?#]+)/);
  try { h.referer = m ? dec(m[1]) : target.origin + '/'; } catch { h.referer = target.origin + '/'; }
  if (req.headers.origin) h.origin = target.origin;
  const ck = cookieHeader(jar, target); if (ck) h.cookie = ck;
  for (const k in req.headers) if (/^(x-youtube-|x-goog-|x-requested-with$|x-csrf-token$|authorization$)/.test(k)) h[k] = req.headers[k];
  if (req.headers['x-origin']) h['x-origin'] = target.origin;
  return h;
}

function handleProxy(req, res, sid, setSid, target) {
  const err = checkTarget(target, req); if (err) return errorPage(res, 403, err);
  const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = +target.port || (target.protocol === 'https:' ? 443 : 80);
  const jar = jarFor(sid);
  const h = upstreamHeaders(req, target, jar);
  h['accept-encoding'] = 'gzip, deflate, br';
  for (const k of ['content-type', 'content-encoding', 'content-length', 'range', 'if-range', 'if-none-match', 'if-modified-since']) if (req.headers[k]) h[k] = req.headers[k];
  if (req.headers.range) h['accept-encoding'] = 'identity';   // الميديا: مفيش ضغط عشان الـ range يشتغل صح
  const MEDIA_TO = 180000;

  const lib = target.protocol === 'https:' ? https : http;
  const idem = req.method === 'GET' || req.method === 'HEAD';
  let cur = null, gone = false;
  req.on('aborted', () => { gone = true; if (cur) cur.destroy(); });
  res.on('close', () => { if (!res.writableEnded && cur) cur.destroy(); });

  const onResponse = ur => {
    if (ur.statusCode >= 400) console.log('[upstream]', ur.statusCode, req.method, target.origin + target.pathname.slice(0, 100));
    const sc = ur.headers['set-cookie']; if (sc) storeCookies(jar, host, sc);
    const out = {};
    for (const [k, v] of Object.entries(ur.headers)) if (!STRIP.has(k)) out[k] = v;
    if (setSid) out['set-cookie'] = [setCookie('pxsid', sid, '; Max-Age=31536000')];
    if (ur.headers.location) out.location = rewriteUrl(ur.headers.location, target.href);
    if (ur.headers.refresh) out.refresh = ur.headers.refresh.replace(/(^\s*[\d.]*\s*[;,]\s*url\s*=\s*)(['"]?)([^'";]+)\2/i, (m, p2, q2, link) => p2 + q2 + rewriteUrl(link, target.href) + q2);
    const ct = (ur.headers['content-type'] || '').toLowerCase();
    const isHtml = /text\/html|application\/xhtml/.test(ct), isCss = /text\/css/.test(ct);
    const dest = String(req.headers['sec-fetch-dest'] || '');
    const isJs = JS_REWRITE && /javascript|ecmascript/.test(ct) && !/worker/.test(dest) && !JS_BYPASS.some(b => host === b || host.endsWith('.' + b)) &&
      !(+ur.headers['content-length'] > JS_MAX) && ur.statusCode === 200;
    ur.on('error', () => res.destroy());
    if (/^(video|audio)\//.test(ct) || /octet-stream|mpegurl/.test(ct)) { try { ur.socket.setTimeout(MEDIA_TO); } catch {} }   // فيديو/صوت: مهلة أطول
    if (!(isHtml || isCss || isJs) || req.method === 'HEAD' || ur.statusCode === 304) { res.writeHead(ur.statusCode, out); return ur.pipe(res); }
    const chunks = []; let size = 0, passthru = false;
    ur.on('data', c => {
      if (passthru) return res.write(c);
      size += c.length;
      if (size > (isJs ? JS_MAX : MAX_REWRITE)) {
        if (isJs) { passthru = true; res.writeHead(ur.statusCode, out); res.write(Buffer.concat(chunks)); chunks.length = 0; return res.write(c); }   // JS كبير: يعدي زي ما هو
        ur.destroy(); return errorPage(res, 502, 'الصفحة كبيرة قوي');
      }
      chunks.push(c);
    });
    ur.on('end', () => {
      if (passthru) return res.end();
      if (res.headersSent) return;
      try {
        const raw = decompress(Buffer.concat(chunks), (ur.headers['content-encoding'] || '').toLowerCase());
        const cs = (ct.match(/charset=["']?([^;"'\s]+)/) || [])[1] || 'utf-8'; let text;
        try { text = new TextDecoder(cs).decode(raw); } catch { text = raw.toString('utf8'); }
        text = isHtml ? rewriteHtml(text, target.href) : isJs ? rewriteJs(text) : rewriteCss(text, target.href);
        delete out['content-encoding']; delete out['content-length']; delete out['etag'];
        out['content-type'] = (isHtml ? 'text/html' : isJs ? 'application/javascript' : 'text/css') + '; charset=utf-8';
        if (!isJs) out['cache-control'] = 'no-store';
        if (isHtml) console.log('[page]', ur.statusCode, target.origin + target.pathname.slice(0, 80));
        res.writeHead(ur.statusCode, out); res.end(text);
      } catch (e) { console.error('[rewrite]', target.href.slice(0, 120), e && e.message); errorPage(res, 502, 'فشل تعديل الصفحة'); }
    });
  };

  const attempt = n => {
    let up;
    try {
      up = lib.request({ hostname: host, port, path: target.pathname + target.search, method: req.method, headers: h, lookup: safeLookup,
        timeout: req.headers.range ? MEDIA_TO : TIMEOUT, agent: AGENTS[target.protocol], maxHeaderSize: 65536 }, onResponse);
    } catch (e) { console.error('[proxy] build', target.href.slice(0, 120), e.code || e.message); return errorPage(res, 502, 'طلب غير صالح (' + (e.code || e.message) + ')'); }
    cur = up;
    up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    up.on('error', e => {
      const code = e.code || (e.errors && e.errors[0] && e.errors[0].code) || e.message;
      const all = e.errors ? ' [' + e.errors.map(x => x.address + ':' + x.code).join(', ') + ']' : '';
      console.error('[proxy]', target.href.slice(0, 120), code, all, n ? '(retry ' + n + ')' : '');
      if (gone || res.headersSent) return res.destroy();
      if (idem && n < 2 && RETRY.has(code)) return setTimeout(() => attempt(n + 1), 150);
      errorPage(res, 502, e.message === 'blocked-address' ? 'العنوان ده غير مسموح' : 'مقدرتش أوصل للموقع', { code, host: target.hostname });
    });
    if (idem) up.end(); else req.pipe(up);
  };
  attempt(0);
}

// ---------- WebSocket tunnel ----------
function handleUpgrade(req, socket, head) {
  const bye = (code = 400) => { try { socket.end(`HTTP/1.1 ${code} Error\r\nConnection: close\r\n\r\n`); } catch {} };
  const cookies = parseCookies(req.headers.cookie);
  const auth = authOf(cookies); if (!auth) return bye(401);
  const ip = clientIp(req);
  if (store.isBanned(ip)) return bye(403);
  if (limited(ip)) return bye(429);
  const target = resolveTarget(req);
  if (!target || typeof target === 'string' || checkTarget(target, req)) return bye(403);
  const sid = sidFor(auth, cookies); if (!sid) return bye(401);
  const jar = jarFor(sid), host = target.hostname.replace(/^\[|\]$/g, '');
  const h = upstreamHeaders(req, target, jar);
  h.connection = 'Upgrade'; h.upgrade = 'websocket';
  for (const k of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) if (req.headers[k]) h[k] = req.headers[k];
  h.origin = target.origin;
  const lib = target.protocol === 'https:' ? https : http;
  const up = lib.request({ hostname: host, port: +target.port || (target.protocol === 'https:' ? 443 : 80), path: target.pathname + target.search, method: 'GET', headers: h, lookup: safeLookup, timeout: TIMEOUT });
  up.on('upgrade', (ur, us, uhead) => {
    let r = 'HTTP/1.1 101 Switching Protocols\r\n';
    for (let i = 0; i < ur.rawHeaders.length; i += 2) r += `${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}\r\n`;
    socket.write(r + '\r\n'); if (uhead && uhead.length) socket.write(uhead);
    if (head && head.length) us.write(head);
    us.pipe(socket); socket.pipe(us);
    const kill = () => { us.destroy(); socket.destroy(); }; us.on('error', kill); socket.on('error', kill); us.on('close', kill); socket.on('close', kill);
  });
  up.on('response', r => { bye(r.statusCode || 502); r.resume(); });
  up.on('timeout', () => up.destroy()); up.on('error', () => bye(502));
  up.end();
}

// ---------- Auth (مفاتيح + أدمن) ----------
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const eq = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const adminSig = ADMIN_KEY ? crypto.createHmac('sha256', SECRET).update('admin:' + ADMIN_KEY).digest('hex') : '';
// جلسة المواقع (كوكيز تسجيل الدخول جواها) مربوطة بمفتاح الدخول + الجهاز، مش بكوكي عام في المتصفح.
// ده يمنع إنه لو حد سجّل دخول بمفتاح على جهاز، وبعدين حد تاني استخدم نفس المتصفح بمفتاح مختلف، يلاقي حساباته.
function sidFor(auth, cookies) {
  if (auth.rec) return 'k' + sha(auth.rec.id + '.' + auth.sess);
  return cookies.pxsid && /^[a-f0-9]{32}$/.test(cookies.pxsid) ? cookies.pxsid : null;
}
const ROOT_URL = SUB ? SCHEME + '://' + BASE + PUBPORT : '';
function authOf(cookies) {                       // null = مش مسموح | {admin:true} | {rec,sess} | {open:true}
  if (!ADMIN_KEY) return { open: true };
  const t = cookies.pxauth;
  if (t) {
    if (t.startsWith('admin.')) { if (eq(t.slice(6), adminSig)) return { admin: true }; }
    else { const v = store.verify(t); if (v) return v; }
  }
  return store.settings.open ? { open: true } : null;     // وضع "مفتوح للجميع": من غير مفتاح
}
// زوار من غير مفتاح (في الذاكرة بس) عشان الأدمن يقدر يحظرهم
const LOG_IGNORE = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|adnxs\.com|adsystem\.com|scorecardresearch\.com|facebook\.net)$/;
function isNav(req) { const d = req.headers['sec-fetch-dest']; return req.headers['sec-fetch-mode'] === 'navigate' && (d === 'document' || d === 'iframe' || d === 'frame'); }
setInterval(() => { store.purgeSites(cut => { for (const g of guests.values()) cut(g.sites); }); }, 3600000).unref();
function baseHost(h) {
  const p = h.split('.'); if (p.length <= 2 || net.isIP(h)) return h;
  const l = p[p.length - 1], sl = p[p.length - 2];
  return (l.length === 2 && sl.length <= 3) ? p.slice(-3).join('.') : p.slice(-2).join('.');
}
// اقتراحات البحث (من DuckDuckGo، أو SUGGEST_URL لو عايز مصدر تاني)
const SUGGEST_URL = process.env.SUGGEST_URL || 'https://duckduckgo.com/ac/?type=list&q=';
const sugCache = new Map();
function handleSuggest(res, q) {
  const term = (q.get('q') || '').trim().slice(0, 100);
  if (term.length < 2) return sendJson(res, 200, []);
  const hit = sugCache.get(term); if (hit && Date.now() - hit.t < 300000) return sendJson(res, 200, hit.v);
  let sent = false; const done = a => { if (sent) return; sent = true; if (a.length) { sugCache.set(term, { t: Date.now(), v: a }); if (sugCache.size > 300) sugCache.delete(sugCache.keys().next().value); } sendJson(res, 200, a); };
  try {
    const u = new URL(SUGGEST_URL + encodeURIComponent(term)), lib = u.protocol === 'https:' ? https : http;
    const rq = lib.get(u, { timeout: 4000, headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } }, ur => {
      const ch = []; let n = 0; ur.on('data', c => { n += c.length; if (n < 2e5) ch.push(c); });
      ur.on('end', () => { try { const j = JSON.parse(Buffer.concat(ch).toString('utf8')); const l = Array.isArray(j) && Array.isArray(j[1]) ? j[1] : Array.isArray(j) ? j.map(x => x && x.phrase) : [];
        done(l.filter(x => typeof x === 'string' && x.length < 120).slice(0, 8)); } catch { done([]); } });
    });
    rq.on('timeout', () => rq.destroy()); rq.on('error', () => done([]));
  } catch { done([]); }
}
const guests = new Map();
function guestSeen(ip) {
  const now = Date.now(); let g = guests.get(ip);
  if (!g) { g = { first: now, last: now, n: 0, b: 0 }; guests.set(ip, g); if (guests.size > 500) guests.delete(guests.keys().next().value); }
  g.last = now; g.n++;
}
// حدود الزوار (من غير مفتاح): استهلاك يومي (نافذة 24 ساعة) + طلبات/دقيقة. الأدمن بيتحكم فيهم من اللوحة، و0 = من غير حد.
const gh = new Map(); setInterval(() => gh.clear(), 60000).unref();
function guestDay(g) { const now = Date.now(); if (!g.dayStart || now - g.dayStart > 864e5) { g.dayStart = now; g.day = 0; } return g; }
function guestOver(ip) {
  const g = guests.get(ip), L = store.settings.guestMB; if (!g || !(L > 0)) return false;
  guestDay(g); return (g.day || 0) >= L * 1048576;
}
function limitPage(res, ip, kind) {
  const g = guests.get(ip), hrs = g && g.dayStart ? Math.max(1, Math.ceil((g.dayStart + 864e5 - Date.now()) / 36e5)) : 24;
  const txt = kind === 'rate' ? 'طلباتك كتير في وقت قصير. استنى دقيقة وجرّب تاني.' : 'وصلت للحد اليومي للاستخدام من غير مفتاح (' + store.settings.guestMB + ' MB). بيتجدد بعد حوالي ' + hrs + ' ساعة.';
  res.writeHead(429, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': kind === 'rate' ? '60' : String(hrs * 3600) });
  res.end('<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><body dir=rtl style="margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;font-family:system-ui,Tahoma,sans-serif;color:#eef1fb;text-align:center;background:radial-gradient(520px 300px at 50% 0,#f5a52430,transparent 70%),#070912"><div style="max-width:400px;padding:28px 22px;border-radius:24px;background:#ffffff09;border:1px solid #222a4a"><div style="font-size:44px">🚧</div><h2 style="margin:10px 0 6px">وصلت للحد</h2><p style="margin:0;color:#8f97b8;font-size:14px;line-height:1.8">' + txt + (kind === 'rate' ? '' : '<br>للاستخدام من غير حد، ادخل بمفتاح.') + '</p>' + (kind === 'rate' ? '' : '<a target=_top href="' + ROOT_URL + '/_login" style="display:inline-block;margin-top:16px;padding:11px 22px;border-radius:14px;color:#fff;text-decoration:none;font-weight:600;background:linear-gradient(135deg,#38bdf8,#5b6cff 50%,#8b5cf6)">🔑 عندي مفتاح</a>') + '</div>');
}
function banPage(res) {
  res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end('<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>NEXVIEW</title><body dir=rtl style="margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;font-family:system-ui,Tahoma,sans-serif;color:#eef1fb;text-align:center;background:radial-gradient(520px 300px at 50% 0,#e5484d33,transparent 70%),#070912"><div style="max-width:380px;padding:28px 22px;border-radius:24px;background:#ffffff09;border:1px solid #222a4a"><div style="font-size:46px">🚫</div><h2 style="margin:10px 0 6px">تم حظر الوصول</h2><p style="margin:0;color:#8f97b8;font-size:14px;line-height:1.7">تم حظر عنوانك من استخدام الخدمة. لو شايف إن ده حصل بالغلط، كلّم صاحب الخدمة.</p></div>');
}
const fails = new Map();                          // حماية من تخمين المفاتيح
const isBlockedIp = ip => { const a = (fails.get(ip) || []).filter(t => Date.now() - t < 600000); fails.set(ip, a); return a.length >= 8; };
const failIp = ip => { const a = fails.get(ip) || []; a.push(Date.now()); fails.set(ip, a); if (fails.size > 5000) fails.delete(fails.keys().next().value); };
const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MSG = { bad: 'المفتاح غلط', disabled: 'المفتاح ده معطّل', expired: 'المفتاح ده انتهت صلاحيته', devices: 'المفتاح ده وصل للحد الأقصى من الأجهزة', rate: 'محاولات كتير. استنى شوية وجرّب تاني' };
const PAGE = (title, action, err, val, ph) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>NEXVIEW</title><link rel=icon href="${LOGO_URI}"><meta name=theme-color content="#070912"><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;font-family:system-ui,"Segoe UI",Tahoma,sans-serif;color:#eef1fb;background:radial-gradient(600px 320px at 50% 0,#5b6cff33,transparent 70%),radial-gradient(420px 300px at 90% 80%,#8b5cf626,transparent 70%),#070912}form{display:grid;gap:12px;width:min(92vw,340px);padding:28px 22px;border-radius:24px;background:#ffffff09;border:1px solid #222a4a;backdrop-filter:blur(10px);box-shadow:0 30px 80px -30px #5b6cff66;text-align:center}img{width:84px;height:84px;margin:0 auto;filter:drop-shadow(0 8px 24px #5b6cff88)}h1{margin:0;font-size:28px;letter-spacing:.09em;background:linear-gradient(135deg,#38bdf8,#5b6cff 50%,#8b5cf6);-webkit-background-clip:text;background-clip:text;color:transparent}p{margin:0 0 4px;color:#8f97b8;font-size:14px}input{padding:13px;border-radius:14px;border:1px solid #222a4a;background:#0c1020;color:#fff;direction:ltr;text-align:center;font:inherit;outline:0}input:focus{border-color:#5b6cff;box-shadow:0 0 0 3px #5b6cff33}button{padding:13px;border:0;border-radius:14px;background:linear-gradient(135deg,#38bdf8,#5b6cff 50%,#8b5cf6);color:#fff;font:inherit;font-weight:600;cursor:pointer}button:hover{filter:brightness(1.1)}small{color:#ff7b7b}</style><body dir=rtl><form method=post action=${action}><img src="${LOGO_URI}" alt=""><h1>NEXVIEW</h1><p>${esc(title)}</p><input name=k value="${esc(val || '')}" placeholder="${esc(ph)}" autocomplete=off autocapitalize=off spellcheck=false autofocus><button>دخول</button>${err ? '<small>' + esc(MSG[err] || err) + '</small>' : ''}</form>`;
const readBody = (req, max, cb) => { let b = '', big = false; req.on('data', c => { if (b.length < max) b += c; else big = true; }); req.on('end', () => cb(big ? '' : b)); };
const sendJson = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
const sendHtml = (res, code, h, extra = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extra }); res.end(h); };

function handleLogin(req, res, ip, q) {
  if (!ADMIN_KEY) { res.writeHead(302, { location: '/' }); return res.end(); }
  if (req.method !== 'POST') return sendHtml(res, 200, PAGE('🔑 أدخل مفتاح الدخول', '/_login', '', q.get('k'), 'PX-XXXX-XXXX-XXXX-XXXX'));
  if (isBlockedIp(ip)) return sendHtml(res, 429, PAGE('🔑 أدخل مفتاح الدخول', '/_login', 'rate', '', 'PX-XXXX-XXXX-XXXX-XXXX'));
  readBody(req, 1000, body => {
    const k = (new URLSearchParams(body).get('k') || '').trim();
    let token = k && eq(sha(k), sha(ADMIN_KEY)) ? 'admin.' + adminSig : '', err = 'bad';
    if (!token && k) { const r = store.login(k, ip); if (r.token) token = r.token; else err = r.err; }
    if (!token) { failIp(ip); return sendHtml(res, 401, PAGE('🔑 أدخل مفتاح الدخول', '/_login', err, '', 'PX-XXXX-XXXX-XXXX-XXXX')); }
    res.writeHead(302, { location: ROOT_URL + '/', 'set-cookie': setCookie('pxauth', token, '; Max-Age=2592000') }); res.end();
  });
}

function handleAdmin(req, res, url, cookies, ip) {
  if (!ADMIN_KEY) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('ADMIN_KEY غير متظبط'); }
  const loginPage = err => sendHtml(res, err === 'rate' ? 429 : err ? 401 : 200, PAGE('🛠 دخول الأدمن', '/_admin/login', err, '', 'ADMIN_KEY'), { 'x-frame-options': 'DENY' });
  if (url === '/_admin/login' && req.method === 'POST') {
    if (isBlockedIp(ip)) return loginPage('rate');
    return readBody(req, 1000, body => {
      const k = new URLSearchParams(body).get('k') || '';
      if (!eq(sha(k), sha(ADMIN_KEY))) { failIp(ip); return loginPage('bad'); }
      res.writeHead(302, { location: '/_admin', 'set-cookie': [setAdminCookie(adminSig, '; Max-Age=86400'), setCookie('pxauth', 'admin.' + adminSig, '; Max-Age=2592000')] }); res.end();
    });
  }
  if (url === '/_admin/logout') { res.writeHead(204, { 'set-cookie': [setAdminCookie('', '; Max-Age=0')] }); return res.end(); }
  const isAdmin = cookies.pxadmin && eq(cookies.pxadmin, adminSig);
  if (!isAdmin) return url === '/_admin' && req.method === 'GET' ? loginPage('') : sendJson(res, 401, { error: 'unauthorized' });
  if (url === '/_admin') return sendHtml(res, 200, ADMIN_HTML, { 'x-frame-options': 'DENY' });
  if (req.headers['x-px-admin'] !== '1') return sendJson(res, 403, { error: 'forbidden' });
  if (url === '/_admin/api/keys' && req.method === 'GET') {
    const gl = [...guests].sort((a, b) => b[1].last - a[1].last).slice(0, 100).map(([gip, g]) => ({ ip: gip, n: g.n, b: g.b || 0, day: guestDay(g).day || 0, limited: guestOver(gip), top: store.sitesOf(g.sites).sort((a, b) => b.n - a.n).slice(0, 3).map(x => x.host), first: g.first, last: g.last, banned: store.isBanned(gip) }));
    const cut = Date.now() - 300000, online = [];
    for (const k of store.data.keys) if (k.lastUsed > cut) { const ss = store.sitesOf(k.sites); online.push({ kind: 'key', name: k.label, ip: k.lastIp || '', last: k.lastUsed, site: ss[0] ? ss[0].host : '', devices: Object.values(k.sessions).filter(t => t > cut).length }); }
    for (const [gip, g] of guests) if (g.last > cut) { const ss = store.sitesOf(g.sites); online.push({ kind: 'guest', name: 'زائر', ip: gip, last: g.last, site: ss[0] ? ss[0].host : '', devices: 1 }); }
    online.sort((a, b) => b.last - a.last);
    return sendJson(res, 200, { online, keys: store.list(), persistent: store.persistent, settings: store.settings, share: { ...share.stats(), on: !!store.settings.shareOn, relayMB: store.settings.shareRelayMB }, bans: store.data.bans, guests: gl, blocked: store.data.blocked, staticBlocked: BLOCK.length, stats: { since: store.data.stats.since, total: store.data.stats.total, top: store.topHosts(12) } });
  }
  if ((url === '/_admin/api/block' || url === '/_admin/api/unblock') && req.method === 'POST')
    return readBody(req, 500, body => { try {
      const d = JSON.parse(body || '{}');
      if (url === '/_admin/api/unblock') { store.unblock(d.domain); return sendJson(res, 200, { ok: true }); }
      const e = store.block(d.domain); e ? sendJson(res, 400, { error: e }) : sendJson(res, 200, { ok: true });
    } catch { sendJson(res, 400, { error: 'bad request' }); } });
  if (url === '/_admin/api/sites' && req.method === 'GET') {
    const sq = new URL(req.url, 'http://x').searchParams, id = sq.get('id'), gip = sq.get('ip');
    if (id) { const k = store.data.keys.find(x => x.id === id); return k ? sendJson(res, 200, { name: k.label, sites: store.sitesOf(k.sites) }) : sendJson(res, 404, { error: 'not found' }); }
    const g = guests.get(store.normIp(gip) === gip ? gip : gip); return sendJson(res, 200, { name: gip, sites: g ? store.sitesOf(g.sites) : [] });
  }
  if (url === '/_admin/api/clearsites' && req.method === 'POST')
    return readBody(req, 300, body => { try { const d = JSON.parse(body || '{}'); store.clearSites(d.id && String(d.id)); if (!d.id) for (const g of guests.values()) g.sites = {}; if (d.ip && guests.get(d.ip)) guests.get(d.ip).sites = {}; sendJson(res, 200, { ok: true }); } catch { sendJson(res, 400, { error: 'bad request' }); } });
  if (url === '/_admin/api/resetstats' && req.method === 'POST') { store.resetStats(); return sendJson(res, 200, { ok: true }); }
  if (url === '/_admin/api/backup' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="nexview-backup-' + new Date().toISOString().slice(0, 10) + '.json"' });
    return res.end(JSON.stringify({ app: 'nexview', v: 1, at: Date.now(), data: { secret: store.data.secret, keys: store.data.keys.map(k => ({ ...k, sites: undefined })), bans: store.data.bans, blocked: store.data.blocked, settings: store.data.settings } }));
  }
  if (url === '/_admin/api/restore' && req.method === 'POST')
    return readBody(req, 8e6, body => { try {
      const e = store.restore(JSON.parse(body || '{}')); e ? sendJson(res, 400, { error: e }) : sendJson(res, 200, { ok: true });
    } catch { sendJson(res, 400, { error: 'الملف مش JSON صالح (أو أكبر من الحد)' }); } });
  if (url === '/_admin/api/settings' && req.method === 'POST')
    return readBody(req, 500, body => { try { const d = JSON.parse(body || '{}'); if (typeof d.open === 'boolean') store.setOpen(d.open); if (typeof d.announce === 'string') store.setAnnounce(d.announce); if (typeof d.logSites === 'boolean' || d.logDays) store.setLog(d.logSites, +d.logDays); if ('guestMB' in d || 'guestRate' in d) store.setLimits(d.guestMB, d.guestRate); if (typeof d.shareOn === 'boolean' || 'shareRelayMB' in d) store.setShare(d.shareOn, d.shareRelayMB); sendJson(res, 200, { ok: true }); } catch { sendJson(res, 400, { error: 'bad request' }); } });
  if ((url === '/_admin/api/ban' || url === '/_admin/api/unban') && req.method === 'POST')
    return readBody(req, 1000, body => { try {
      const d = JSON.parse(body || '{}'), bip = store.normIp(d.ip);
      if (!/^[0-9a-f:.]{3,45}$/.test(bip)) return sendJson(res, 400, { error: 'IP غير صحيح' });
      if (url === '/_admin/api/unban') { store.unban(bip); return sendJson(res, 200, { ok: true }); }
      if (bip === store.normIp(ip)) return sendJson(res, 400, { error: 'ده الـIP بتاعك إنت، مش هينفع تحظر نفسك' });
      store.ban(bip, d.reason); sendJson(res, 200, { ok: true });
    } catch { sendJson(res, 400, { error: 'bad request' }); } });
  if (url === '/_admin/api/keys' && req.method === 'POST')
    return readBody(req, 4000, body => { try {
      const d = JSON.parse(body || '{}');
      if (d.key && eq(sha(String(d.key).trim()), sha(ADMIN_KEY))) return sendJson(res, 400, { error: 'ده نفس مفتاح الأدمن، اختار غيره' });
      const r = store.create(d); if (r.err) return sendJson(res, 400, { error: r.err });
      sendJson(res, 200, { key: r.key, id: r.rec.id });
    } catch { sendJson(res, 400, { error: 'bad request' }); } });
  const m = url.match(/^\/_admin\/api\/keys\/([a-f0-9]{10})$/);
  if (m && req.method === 'POST')
    return readBody(req, 4000, body => { try {
      const d = JSON.parse(body || '{}');
      store.update(m[1], String(d.action), d.arg) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'not found' });
    } catch { sendJson(res, 400, { error: 'bad request' }); } });
  sendJson(res, 404, { error: 'not found' });
}

// ---------- بحث عبر SearXNG (اختياري) ----------
function handleSearch(req, res, q) {
  if (!SEARX) return errorPage(res, 404, 'SearXNG مش متظبط (SEARXNG_URL)');
  const term = (q.get('q') || '').trim().slice(0, 300), page = Math.max(1, Math.min(20, +q.get('p') || 1));
  const render = (body, err) => {
    const px = JSON.stringify({ base: 'http://x/', sub: SUB ? { base: BASE, scheme: SCHEME, port: PUBPORT } : null }).replace(/</g, '\\u003c');
    sendHtml(res, 200, `<!doctype html><html dir=rtl lang=ar><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${esc(term || 'بحث')}</title>
<style>body{font:15px system-ui;background:#0f1117;color:#eceef5;margin:0;padding:16px}.w{max-width:720px;margin:0 auto}form{display:flex;gap:8px;margin-bottom:18px}input{flex:1;min-width:0;padding:12px;border-radius:10px;border:1px solid #272b3b;background:#171a24;color:#fff;direction:ltr;font:inherit}button{padding:12px 16px;border:0;border-radius:10px;background:#4f7cff;color:#fff;font:inherit}
.r{margin:0 0 20px}.r a.t{color:#8ab4ff;font-size:17px;text-decoration:none;display:block;direction:ltr;text-align:start}.r a.t:hover{text-decoration:underline}.r small{display:block;color:#7fbf8f;direction:ltr;text-align:start;margin:2px 0}.r p{margin:4px 0 0;color:#b8bdd0;line-height:1.55}
.a{background:#171a24;border:1px solid #272b3b;border-radius:10px;padding:12px;margin-bottom:16px}.sg a,.pg a{display:inline-block;margin:0 0 8px 8px;padding:6px 12px;border-radius:99px;background:#171a24;border:1px solid #272b3b;color:#eceef5;text-decoration:none}.e{color:#f99;text-align:center;padding:30px}</style>
<div class=w><form action=/_search><input name=q value="${esc(term)}" autofocus placeholder="ابحث..."><button>بحث</button></form>${body}</div>
<script>window.__PX=${px};window.__PX.base=location.href</script><script src="/px-client.js"></script>`);
  };
  if (!term) return render('');
  const u = new URL(SEARX + '/search'); u.search = new URLSearchParams({ q: term, format: 'json', pageno: page, safesearch: '0' }).toString();
  const lib = u.protocol === 'https:' ? https : http;
  const rq = lib.request(u, { method: 'GET', timeout: 12000, headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' } }, ur => {
    const ch = []; let n = 0;
    ur.on('data', c => { n += c.length; if (n < 3e6) ch.push(c); });
    ur.on('end', () => {
      let j; try { j = JSON.parse(Buffer.concat(ch).toString('utf8')); } catch { return render('<div class=e>رد SearXNG مش JSON. فعّل <code>json</code> في search.formats في settings.yml</div>'); }
      let h = '';
      for (const a of (j.answers || []).slice(0, 2)) h += `<div class=a>${esc(typeof a === 'string' ? a : a.answer || '')}</div>`;
      const list = (j.results || []).filter(r => /^https?:\/\//i.test(r.url || ''));
      for (const r of list) { let host = ''; try { host = new URL(r.url).hostname; } catch {}
        h += `<div class=r><a class=t href="${esc(rewriteUrl(r.url, r.url))}">${esc(r.title || r.url)}</a><small>${esc(host)}</small>${r.content ? '<p>' + esc(r.content.slice(0, 280)) + '</p>' : ''}</div>`; }
      if (!list.length) h += '<div class=e>مفيش نتايج</div>';
      const sg = (j.suggestions || []).slice(0, 6); if (sg.length) h += '<div class=sg>' + sg.map(x => `<a href="/_search?q=${encodeURIComponent(x)}">${esc(x)}</a>`).join('') + '</div>';
      h += '<div class=pg>' + (page > 1 ? `<a href="/_search?q=${encodeURIComponent(term)}&p=${page - 1}">→ السابق</a>` : '') + (list.length ? `<a href="/_search?q=${encodeURIComponent(term)}&p=${page + 1}">التالي ←</a>` : '') + '</div>';
      render(h);
    });
  });
  rq.on('timeout', () => rq.destroy(new Error('timeout')));
  rq.on('error', e => { console.error('[searx]', e.code || e.message); if (!res.headersSent) render('<div class=e>مقدرتش أوصل لـ SearXNG (' + esc(e.code || e.message) + ')</div>'); });
  rq.end();
}

// ---------- نقل الملفات ----------
const share = require('./lib/share')({
  store, sendJson, readBody,
  over: (auth, ip) => !!(auth.open && ADMIN_KEY && guestOver(ip)),
  onBytes: (auth, ip, n) => { store.addUsage(auth.rec || null, 'نقل ملفات (سيرفر)', n); if (auth.open) { const g = guests.get(ip); if (g) { g.b = (g.b || 0) + n; guestDay(g); g.day = (g.day || 0) + n; } } },
});
// ---------- منصة الفيديو ----------
const yt = require('./lib/yt')({
  dataDir: DATA_DIR,
  sendJson, safeLookup, limited,
  over: (auth, ip) => !!(auth.open && ADMIN_KEY && guestOver(ip)),
  onBytes: (auth, ip, n) => { store.addUsage(auth.rec || null, 'فيديو (سيرفر)', n); if (auth.open) { const g = guests.get(ip); if (g) { g.b = (g.b || 0) + n; guestDay(g); g.day = (g.day || 0) + n; } } },
});
// ---------- Server ----------
const server = http.createServer((req, res) => {
  const ip = clientIp(req);
  const cookies = parseCookies(req.headers.cookie);
  const url = req.url.split('?')[0];
  if (url !== '/health' && store.isBanned(ip) && !(ADMIN_KEY && cookies.pxadmin && eq(cookies.pxadmin, adminSig))) return banPage(res);
  const sub = isSubHost(req);

  if (!sub) {
    if (url === '/health') { res.writeHead(200); return res.end('ok'); }
    if (url === '/_login') return handleLogin(req, res, ip, new URL(req.url, 'http://x').searchParams);
    if (url === '/_logout') { res.writeHead(302, { location: '/_login', 'set-cookie': [setCookie('pxauth', '', '; Max-Age=0')] }); return res.end(); }
    if (url === '/_newsession') {   // بيمسح تسجيل الدخول في كل المواقع (كوكيز الجلسة)، من غير ما يلمس مفتاح الدخول أو إحصائيات الأدمن
      const a = authOf(cookies), s2 = a && sidFor(a, cookies);
      if (s2) { jars.delete(s2); jarsDirty = true; }
      res.writeHead(302, { location: ROOT_URL + '/', 'set-cookie': [setCookie('pxsid', '', '; Max-Age=0')] }); return res.end();
    }
    if (url === '/_admin' || url.startsWith('/_admin/')) return handleAdmin(req, res, url, cookies, ip);
  }
  const auth = authOf(cookies);
  if (!auth) {
    if (req.method === 'GET' && (sub || url === '/' || url === '/_go' || url === '/_search')) { res.writeHead(302, { location: ROOT_URL + '/_login' }); return res.end(); }
    res.writeHead(401); return res.end('Unauthorized');
  }

  if (url === '/_log' && req.method === 'POST') {
    if (limited(ip)) { res.writeHead(429); return res.end(); }
    return readBody(req, 2000, b => { console.log('[client]', b.replace(/[\r\n]+/g, ' ').slice(0, 600)); res.writeHead(204); res.end(); });
  }

  if (!sub) {
    const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    if (STATIC[url]) { res.writeHead(200, { ...sec, 'content-type': STATIC[url][1], 'cache-control': 'no-cache', ...(STATIC[url][2] || {}) }); return res.end(STATIC[url][0]); }
    const q = new URL(req.url, 'http://x').searchParams;
    if (url.startsWith('/_share/')) return share.handle(req, res, url, auth, ip);
    if (url.startsWith('/_yt/')) return yt.handle(req, res, url, auth, ip, q);
    if (url === '/_info') return sendJson(res, 200, { announce: store.settings.announce || '', left: auth.rec && auth.rec.expires ? auth.rec.expires - Date.now() : null });
    if (url === '/_suggest') { if (limited(ip)) { res.writeHead(429); return res.end(); } return handleSuggest(res, q); }
    if (url === '/_search') { if (auth.rec) store.touch(auth, ip); return handleSearch(req, res, q); }
    if (url === '/_go') {            // يحوّل أي رابط لرابط البروكسي (path أو subdomain)
      try {
        const t = new URL(q.get('u')); if (!/^https?:$/.test(t.protocol)) throw 0;
        res.writeHead(302, { location: SUB ? subUrl(t) : PREFIX + enc(t.href) + t.hash }); return res.end();
      } catch { return errorPage(res, 400, 'رابط غير صالح'); }
    }
    if (url === '/_oid' && SUB) {    // بيستخدمه الـ client script لتحويل origin لـ subdomain
      try {
        const o = new URL(q.get('o')); if (!/^https?:$/.test(o.protocol)) throw 0;
        const origin = req.headers.origin || '', okOrigin = origin.endsWith('.' + BASE + PUBPORT) || origin.includes('.' + BASE + ':') || origin.endsWith('.' + BASE);
        res.writeHead(200, { 'content-type': 'text/plain', ...(okOrigin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}) });
        return res.end(oid(o.origin));
      } catch { res.writeHead(400); return res.end(); }
    }
  }

  const target = resolveTarget(req);
  if (target === null) { res.writeHead(404); return res.end('Not found'); }
  if (target === 'unknown') return errorPage(res, 404, 'الموقع ده غير معروف (افتحه من الصفحة الرئيسية)');
  if (target === 'invalid') return errorPage(res, 400, 'رابط غير صالح');
  if (limited(ip)) { res.writeHead(429, { 'retry-after': '60' }); return res.end('Too many requests'); }
  if (auth.rec) store.touch(auth, ip); else if (auth.open && ADMIN_KEY) guestSeen(ip);
  if (auth.open && ADMIN_KEY) {
    const R = store.settings.guestRate; if (R > 0) { const n = (gh.get(ip) || 0) + 1; gh.set(ip, n); if (n > R) return isNav(req) ? limitPage(res, ip, 'rate') : (res.writeHead(429, { 'retry-after': '60' }), res.end('Too many requests')); }
    if (guestOver(ip)) return isNav(req) ? limitPage(res, ip, 'quota') : (res.writeHead(429, { 'retry-after': '3600' }), res.end('Daily limit reached'));
  }
  let sid = sidFor(auth, cookies), setSid = false;
  if (!sid) { sid = crypto.randomBytes(16).toString('hex'); setSid = true; }
  if (isNav(req) && !auth.admin) { const bh = baseHost(target.hostname); if (!LOG_IGNORE.test(bh)) {
    if (auth.rec) store.logSite(auth.rec, bh);
    else if (auth.open && store.settings.logSites) { const g = guests.get(ip); if (g) { const m = g.sites || (g.sites = {}), e = m[bh] || (m[bh] = { n: 0, last: 0 }); e.n++; e.last = Date.now(); if (Object.keys(m).length > 60) delete m[Object.keys(m).sort((a, b) => m[a].last - m[b].last)[0]]; } } } }
  let bytes = 0; const ow = res.write, oe = res.end, cnt = c => { if (c && typeof c !== 'function') bytes += typeof c === 'string' ? Buffer.byteLength(c) : c.length; };
  res.write = function (c, ...a) { cnt(c); return ow.call(this, c, ...a); };
  res.end = function (c, ...a) { cnt(c); return oe.call(this, c, ...a); };
  res.on('close', () => { store.addUsage(auth.rec || null, baseHost(target.hostname), bytes); if (auth.open) { const g = guests.get(ip); if (g) { g.b = (g.b || 0) + bytes; guestDay(g); g.day = (g.day || 0) + bytes; } } });
  handleProxy(req, res, sid, setSid, target);
});
server.on('upgrade', handleUpgrade);
server.listen(PORT, () => console.log(`[v2.6] (جلسات المواقع معزولة لكل مفتاح/جهاز) Proxy running on port ${PORT} (${SUB ? 'subdomain mode: *.' + BASE : 'path mode'}) | keys: ${ADMIN_KEY ? 'on' : 'OFF'} | js-rewrite: ${JS_REWRITE ? 'on' : 'off'} | searxng: ${SEARX ? 'on' : 'off'} | data: ${DATA_DIR}`));
