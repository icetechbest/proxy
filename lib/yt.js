'use strict';
// منصة فيديو (بحث + مشغّل) فوق yt-dlp اللي شغّال على نفس السيرفر (من غير Invidious ولا Piped).
// السيرفر بيستخرج روابط الفيديو بـ yt-dlp وبيمرّرها للمتصفح عن طريقه، فجهازك مش محتاج يوصل لـ youtube.com.
// لو يوتيوب طلب "تحقق إنك مش روبوت" من IP السيرفر: ضيف كوكيز حساب (YT_COOKIES أو الملف DATA_DIR/yt-cookies.txt).
const https = require('https'), http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path'), os = require('os');
const { execFile } = require('child_process');

const BIN = process.env.YT_DLP_BIN || 'yt-dlp';
const HOME_Q = (process.env.YT_HOME_QUERY || 'trending').slice(0, 100);
const EXTRA = (process.env.YT_DLP_ARGS || '').split(/\s+/).filter(Boolean);       // مثال: --extractor-args youtube:player_client=tv
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const ID = /^[\w-]{11}$/;
const SECRET = crypto.randomBytes(24);
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url').slice(0, 24);
const str = (v, n = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);
const num = v => (Number.isFinite(+v) && +v >= 0 ? Math.floor(+v) : 0);
const BOT = /sign in to confirm|not a bot|captcha/i;

module.exports = function createYt({ sendJson, safeLookup, onBytes, over, limited, dataDir }) {
  // ---------- الكوكيز (اختياري) ----------
  // YT_COOKIES = نص Netscape (أو base64 له)، أو الملف DATA_DIR/yt-cookies.txt. بنكتبه نسخة مؤقتة لأن yt-dlp بيحدّثه.
  let cookieFile = '';
  try {
    let txt = (process.env.YT_COOKIES || '').trim();
    if (txt && !/^#|\t/.test(txt)) txt = Buffer.from(txt, 'base64').toString('utf8');
    const src = path.join(dataDir || '.', 'yt-cookies.txt');
    if (!txt && fs.existsSync(src)) txt = fs.readFileSync(src, 'utf8');
    if (txt.trim()) { cookieFile = path.join(os.tmpdir(), 'nex-yt-cookies.txt'); fs.writeFileSync(cookieFile, txt, { mode: 0o600 }); }
  } catch (e) { console.error('[yt] cookies:', e.message); }

  // ---------- تشغيل yt-dlp (3 في نفس الوقت كحد أقصى) ----------
  let jsFlag = true, active = 0; const waitQ = [];
  const slot = () => new Promise(ok => { if (active < 3) { active++; ok(); } else waitQ.push(() => { active++; ok(); }); });
  const free = () => { active--; const n = waitQ.shift(); if (n) n(); };
  const baseArgs = () => ['--no-warnings', '--no-playlist', '--socket-timeout', '15', '--ignore-config', ...(jsFlag ? ['--js-runtimes', 'node'] : []), ...(cookieFile ? ['--cookies', cookieFile] : []), ...EXTRA];
  function runOnce(args, ms) {
    return new Promise((ok, no) => {
      execFile(BIN, [...baseArgs(), ...args], { timeout: ms, maxBuffer: 40e6, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }, (err, out, serr) => {
        if (!err) { try { return ok(JSON.parse(out)); } catch { return no(new Error('رد yt-dlp مش مفهوم')); } }
        const m = String(serr || err.message);
        if (err.code === 'ENOENT') return no(new Error('yt-dlp مش متنصّب على السيرفر'));
        if (/no such option: --js-runtimes/i.test(m)) { jsFlag = false; return no(Object.assign(new Error('retry'), { retry: true })); }
        if (BOT.test(m)) return no(Object.assign(new Error('يوتيوب طلب تحقق إنك مش روبوت من IP السيرفر. ضيف كوكيز حساب (YT_COOKIES أو الملف yt-cookies.txt في الـ Volume) — الشرح في README.'), { bot: true }));
        if (err.killed) return no(new Error('yt-dlp اتأخر'));
        const line = m.split('\n').filter(l => /ERROR/.test(l)).pop() || m.split('\n').filter(Boolean).pop() || err.message;
        no(new Error(str(line.replace(/^ERROR:\s*/, ''), 200)));
      });
    });
  }
  async function ytdlp(args, ms = 60000) {
    await slot();
    try { try { return await runOnce(args, ms); } catch (e) { if (e.retry) return await runOnce(args, ms); throw e; } }
    finally { free(); }
  }

  // ---------- تطبيع ----------
  const card = (id, title, author, dur, views) => ({ id, title: str(title, 160), author: str(author, 80), dur: num(dur), views: num(views), when: '' });
  const entries = j => (j && Array.isArray(j.entries) ? j.entries : []).filter(e => e && ID.test(e.id || '')).map(e => card(e.id, e.title, e.channel || e.uploader, e.duration, e.view_count));
  const cache = new Map();
  const cached = async (key, ms, fn) => {
    const h = cache.get(key); if (h && Date.now() - h.t < ms) return h.v;
    const v = await fn(); cache.set(key, { t: Date.now(), v }); if (cache.size > 300) cache.delete(cache.keys().next().value); return v;
  };
  const PER = 20;
  const search = (q, page) => cached('s|' + q + '|' + page, 300000, async () => {
    const r = entries(await ytdlp(['--flat-playlist', '-J', 'ytsearch' + page * PER + ':' + q])).slice((page - 1) * PER);
    if (!r.length && page === 1) throw new Error('مفيش نتايج'); return r;
  });
  const trending = () => search(HOME_Q, 1);

  const wrap = (u, ua) => { const p = Buffer.from(JSON.stringify({ u, a: ua || '' })).toString('base64url'); return '/_yt/s?p=' + p + '&k=' + sign(p); };
  const video = id => cached('v|' + id, 180000, async () => {
    const j = await ytdlp(['-J', 'https://www.youtube.com/watch?v=' + id]);
    const seen = new Set(), streams = (j.formats || [])
      .filter(f => f && /^https?:/.test(f.url || '') && f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && !/m3u8|dash|ism/i.test(f.protocol || ''))
      .map(f => ({ q: f.height ? f.height + 'p' : str(f.format_note || '?', 12), t: f.ext === 'webm' ? 'webm' : 'mp4', u: f.url, ua: f.http_headers && f.http_headers['User-Agent'], h: f.height || 0 }))
      .filter(f => { const k = f.q + f.t; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => b.h - a.h).slice(0, 6).map(f => ({ q: f.q, t: f.t, u: wrap(f.u, f.ua) }));
    if (!streams.length) throw new Error('مفيش ستريم متاح للفيديو ده (غالباً بث مباشر أو محجوب)');
    let related = []; try { related = (await search(str(j.title, 60) || 'video', 1)).filter(x => x.id !== id).slice(0, 15); } catch {}   // yt-dlp مش بيدّي "مشابهة" فبنبحث بالعنوان
    return { id, title: str(j.title, 200), author: str(j.channel || j.uploader, 80), desc: str(j.description, 1500), dur: num(j.duration), views: num(j.view_count), when: str(j.upload_date, 40), inst: 'yt-dlp', streams, related };
  });

  // ---------- مرور الفيديو ----------
  function stream(req, res, q, auth, ip) {
    let t = null; const p = q.get('p') || '', k = q.get('k') || '';
    try { t = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch {}
    if (!t || !t.u || k.length !== 24 || !crypto.timingSafeEqual(Buffer.from(sign(p)), Buffer.from(k))) { res.writeHead(403); return res.end(); }
    if (over(auth, ip)) { res.writeHead(429); return res.end(); }
    let up, hops = 0, sent = 0; const flush = () => { if (sent) { onBytes(auth, ip, sent); sent = 0; } };
    res.on('close', () => { flush(); if (up) up.destroy(); });
    const fail = code => { if (!res.headersSent) res.writeHead(code); res.end(); };
    const go = urlStr => {
      let u; try { u = new URL(urlStr); } catch { return fail(502); }
      if (!/^https?:$/.test(u.protocol)) return fail(502);
      const h = { 'user-agent': str(t.a, 300) || UA, accept: '*/*' }; if (req.headers.range) h.range = req.headers.range;
      up = (u.protocol === 'https:' ? https : http).get(u, { lookup: safeLookup, timeout: 20000, headers: h }, r => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && hops++ < 4) { r.resume(); return go(new URL(r.headers.location, u).href); }
        if (r.statusCode >= 400 || !/^(video|audio)\//i.test(r.headers['content-type'] || '')) { r.resume(); return fail(r.statusCode >= 400 ? r.statusCode : 502); }
        const oh = { 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' };
        for (const x of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers[x]) oh[x] = r.headers[x];
        res.writeHead(r.statusCode, oh);
        r.on('data', c => { sent += c.length; if (sent >= 1048576) flush(); });
        r.on('error', () => res.destroy());
        r.pipe(res);
      });
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('error', () => fail(502));
    };
    go(t.u);
  }

  // صور مصغّرة: السيرفر بيجيبها من i.ytimg.com
  const thumbs = new Map();
  function thumb(res, id) {
    const no = () => { if (!res.headersSent) { res.writeHead(404); res.end(); } };
    if (!ID.test(id)) return no();
    const send = buf => { res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' }); res.end(buf); };
    const h = thumbs.get(id); if (h) return send(h);
    const rq = https.get('https://i.ytimg.com/vi/' + id + '/mqdefault.jpg', { lookup: safeLookup, timeout: 6000, headers: { 'user-agent': UA } }, r => {
      if (r.statusCode !== 200 || !/^image\//.test(r.headers['content-type'] || '')) { r.resume(); return no(); }
      const ch = []; let n = 0; r.on('data', c => { n += c.length; if (n > 3e5) rq.destroy(); else ch.push(c); });
      r.on('end', () => { const b = Buffer.concat(ch); thumbs.set(id, b); if (thumbs.size > 400) thumbs.delete(thumbs.keys().next().value); send(b); });
      r.on('error', no);
    });
    rq.on('timeout', () => rq.destroy()); rq.on('error', no);
  }

  function handle(req, res, url, auth, ip, q) {
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    if (url === '/_yt/s') return stream(req, res, q, auth, ip);
    if (url.startsWith('/_yt/t/')) return thumb(res, url.slice(7).replace(/\.jpg$/, ''));
    if (limited(ip)) return sendJson(res, 429, { error: 'طلبات كتير، استنى شوية' });
    const fail = e => sendJson(res, e && e.bot ? 503 : 502, { error: (e && e.message) || 'فشل', bot: !!(e && e.bot), cookies: !!cookieFile });
    if (url === '/_yt/status') {   // تشخيص سريع
      return ytdlp(['-J', '--flat-playlist', 'ytsearch1:test'], 30000)
        .then(() => sendJson(res, 200, { ok: true, cookies: !!cookieFile }), e => sendJson(res, 200, { ok: false, error: e.message, cookies: !!cookieFile }));
    }
    if (url === '/_yt/search') {
      const t = str(q.get('q'), 100).trim(); if (!t) return sendJson(res, 200, []);
      const page = Math.min(5, Math.max(1, +q.get('page') || 1));
      return search(t, page).then(r => sendJson(res, 200, r), fail);
    }
    if (url === '/_yt/trending') return trending().then(r => sendJson(res, 200, r), fail);
    if (url === '/_yt/video') {
      const id = q.get('id') || ''; if (!ID.test(id)) return sendJson(res, 400, { error: 'bad id' });
      return video(id).then(r => sendJson(res, 200, r), fail);
    }
    res.writeHead(404); res.end();
  }
  return { handle };
};
